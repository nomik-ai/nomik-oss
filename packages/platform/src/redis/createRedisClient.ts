// Shared, SOTA-tuned factory for every Redis client across the monorepo.
//
// Before this existed, five sites (platform denylist, platform oauth-nonce,
// platform email-idempotency, workspaces-api cost-cap, backoffice-api
// denylist) each duplicated ~25 lines of RedisOptions with slightly different
// retry strategies. Two of those duplicates returned `null` from
// retryStrategy after 5 attempts — meaning ioredis GAVE UP RECONNECTING after
// ~3 seconds of cumulative backoff. Every Redis restart longer than that
// was a service outage until the singleton was rebuilt (which never happens
// at runtime because `connectAttempted` is never reset).
//
// This factory replaces all five sites with one production-grade Redis
// client builder that:
//
//   • **Reconnects forever** — exponential backoff with FULL jitter, capped
//     at REDIS_RETRY_CAP_MS (default 30s). retryStrategy never returns null.
//   • **Auto-resends in-flight commands** on reconnect
//     (autoResendUnfulfilledCommands=true) so a Redis restart doesn't lose
//     the SET that was in flight when the socket dropped.
//   • **Detects half-open sockets** via TCP keepalive (REDIS_KEEPALIVE_MS).
//   • **Waits for Redis to finish RDB/AOF load** before issuing commands
//     (enableReadyCheck=true). Without this, a Redis restart with a large
//     persistence file makes every command fail with LOADING errors.
//   • **Reconnects on READONLY** (primary→replica failover requeues writes)
//     via reconnectOnError.
//   • **Caps single-command latency** via REDIS_COMMAND_TIMEOUT_MS so a
//     wedged Redis can't hang the caller (fail-CLOSED for security paths,
//     fail-OPEN for dedup paths).
//   • **Bounded per-request retries** via REDIS_MAX_RETRIES_PER_REQUEST.
//   • **Process-wide registry** so closeAllRedisClients() can drain every
//     live socket on SIGTERM (no more dangling Redis sockets across restart).
//   • **Instrumented lifecycle events** for /health/redis + observability.
//
// Each call site keeps only its purpose-specific knob (denylist's
// negative cache, cost-cap's lazyConnect, email-idempotency's fail-OPEN
// retry tightness) and passes its purpose tag — everything else is here.

import Redis, { type RedisOptions } from 'ioredis';
import {
  getRedisPoolConfig,
  redisRetryStrategy,
  redisReconnectOnError,
} from '../config/poolConfig';

/** Per-purpose tag so /health/redis can name each registered client and so
 *  metrics/log breadcrumbs are searchable. Adding a new purpose? Update this
 *  union — TypeScript will fail every site that doesn't tag itself. */
export type RedisPurpose =
  | 'denylist'              // platform JWT denylist (fail-CLOSED)
  | 'backoffice-denylist'   // operator denylist (fail-CLOSED)
  | 'oauth-nonce'           // SSO + connector OAuth state nonce (fail-CLOSED)
  | 'email-idempotency'     // sendEmail dedup (fail-OPEN)
  | 'rate-limit'            // shared auth/request rate-limit counter (fail-OPEN → in-memory fallback)
  | 'cost-cap'              // workspaces-api cost rollup cache (fail-CLOSED-to-PG)
  | 'web-cache';            // web_search/web_fetch two-layer cache (fail-OPEN — public content)

/** Lifecycle event observed on a registered client. */
export interface RedisEventRecord {
  /** Monotonic ms timestamp of the event (Date.now). */
  at: number;
  /** Lifecycle phase: connect / ready / reconnecting / end / error. */
  kind: 'connect' | 'ready' | 'reconnecting' | 'end' | 'error';
  /** For 'reconnecting': the delay (ms) ioredis will wait. */
  delayMs?: number;
  /** For 'error': string-coerced error message. */
  error?: string;
}

/** Snapshot returned by getRedisClientStats() — fed to /health/redis. */
export interface RedisClientSnapshot {
  purpose: RedisPurpose;
  /** ioredis socket status (`'wait' | 'connecting' | 'connected' | 'ready' |
   *  'reconnecting' | 'end' | 'close'`). */
  status: string;
  /** ms since the client last entered 'ready' (or null if never ready). */
  msSinceReady: number | null;
  /** Total reconnect attempts observed since the client was created. */
  reconnects: number;
  /** The most recent lifecycle event (for incident triage). */
  lastEvent: RedisEventRecord | null;
  /** Last error message (oldest cleared on next successful ready). */
  lastError: string | null;
}

export interface CreateRedisClientOptions {
  /** Purpose tag — required so we can name the client in health + metrics. */
  purpose: RedisPurpose;
  /** Override default `maxRetriesPerRequest` (default = REDIS_MAX_RETRIES_PER_REQUEST).
   *  Email idempotency sets this to 1 (fail-OPEN tightness). */
  maxRetriesPerRequest?: number;
  /** When true, ioredis does NOT auto-connect on construction; the first command
   *  triggers connect(). Cost-cap uses this so a process that never reads caps
   *  doesn't open a Redis socket at all. */
  lazyConnect?: boolean;
  /** When true, ioredis verifies Redis has finished loading RDB/AOF before
   *  surfacing 'ready'. Defaults to REDIS_ENABLE_READY_CHECK (true). */
  enableReadyCheck?: boolean;
  /** Optional logger for lifecycle events. Each event is logged at info/warn
   *  level so an operator tailing the boot logs sees reconnect activity. */
  logger?: {
    info?: (msg: string, meta?: unknown) => void;
    warn?: (msg: string, meta?: unknown) => void;
    error?: (msg: string, meta?: unknown) => void;
  };
  /** Test/dev opt-out env name. If set in process.env to "true", the factory
   *  returns null (no client built; caller MUST tolerate). Mirrors
   *  REDIS_DENYLIST_DISABLED / REDIS_COST_CACHE_DISABLED / EMAIL_IDEMPOTENCY_DISABLED. */
  disabledEnvVar?: string;
}

/** Internal record — one per live client. */
interface ClientRecord {
  purpose: RedisPurpose;
  client: Redis;
  state: {
    reconnects: number;
    lastReadyAt: number | null;
    lastEvent: RedisEventRecord | null;
    lastError: string | null;
  };
}

const registry = new Map<symbol, ClientRecord>();

/** Resolve REDIS_URL or discrete REDIS_* host/port/password/db env into the
 *  shape ioredis expects. Centralized so a new env (REDIS_USERNAME for ACLs)
 *  is added in one place. */
function resolveConnectionTarget(): string | RedisOptions {
  const url = process.env.REDIS_URL;
  if (url) return url;
  return {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    username: process.env.REDIS_USERNAME || undefined,
    password: process.env.REDIS_PASSWORD || undefined,
    db: parseInt(process.env.REDIS_DB || '0', 10),
  };
}

/** Build a production-grade ioredis client. Returns null when the caller's
 *  `disabledEnvVar` is set to "true" — the caller MUST tolerate null with
 *  its own fail-CLOSED / fail-OPEN policy.
 *
 *  Every returned client is registered process-wide so closeAllRedisClients()
 *  (wired into every service's SIGTERM `onDrain`) drains it cleanly. */
export function createRedisClient(opts: CreateRedisClientOptions): Redis | null {
  if (opts.disabledEnvVar && process.env[opts.disabledEnvVar] === 'true') {
    return null;
  }

  const rc = getRedisPoolConfig();

  // SOTA defaults — every property here is what we want everywhere unless the
  // caller explicitly overrides. The factory's whole purpose is to make these
  // settings invisible to call sites.
  const sharedOptions: RedisOptions = {
    // Bounded per-request retry. Caller can tighten (email-idempotency=1).
    maxRetriesPerRequest: opts.maxRetriesPerRequest ?? rc.maxRetriesPerRequest,
    // Cap single-command latency so a wedged Redis can't hang the caller.
    ...(rc.commandTimeoutMs > 0 ? { commandTimeout: rc.commandTimeoutMs } : {}),
    connectTimeout: rc.connectTimeoutMs,
    // INFINITE auto-reconnect with exponential backoff + full jitter (capped).
    // Never returns null — the prior `times > 5 ? null` policy was the
    // headline bug this factory fixes.
    retryStrategy: redisRetryStrategy,
    // Requeue commands on READONLY (primary→replica failover) + transient
    // socket errors. SOTA pattern from ioredis cluster guidance.
    reconnectOnError: redisReconnectOnError,
    // Resend commands that were in flight when the socket dropped. Safe for
    // every Redis use in this codebase (idempotent SETs, read-only GETs,
    // single-use SET NX, atomic GETDEL).
    autoResendUnfulfilledCommands: rc.autoResendUnfulfilled,
    // TCP keepalive — detect half-open sockets in <2 min instead of waiting
    // for the first command to time out.
    ...(rc.keepAliveMs > 0 ? { keepAlive: rc.keepAliveMs } : {}),
    // Wait for Redis to finish RDB/AOF load before surfacing 'ready'. Without
    // this, a restart-with-snapshot triggers LOADING errors for every command.
    enableReadyCheck: opts.enableReadyCheck ?? rc.enableReadyCheck,
    // Queue commands during the brief "connecting" window so callers don't
    // see ECONNREFUSED on the first request after a restart. ioredis default.
    enableOfflineQueue: true,
    // Connect on construction by default — services bootstrap with a live
    // socket so the first request doesn't pay the connect cost.
    lazyConnect: opts.lazyConnect ?? false,
  };

  // ioredis' offline queue is unbounded by default. Under a sustained Redis
  // outage with high request rate, the queue grows until the process OOMs.
  // We don't have a built-in option to cap it, so we install a queue-aware
  // wrapper below after the client is constructed.

  const target = resolveConnectionTarget();
  const client = typeof target === 'string'
    ? new Redis(target, sharedOptions)
    : new Redis({ ...sharedOptions, ...target });

  // SOTA Phase 3 (hardened): cap the offline queue length to prevent OOM
  // under a sustained Redis outage. ioredis 5.x stores the queue as a Deque
  // (denque) at `.offlineQueue`. Items have shape `{ command, stream, select }`
  // where `command.reject(err)` rejects the deferred. We trim by repeated
  // shift() (Deque has no splice) and defensively skip items whose shape
  // diverges from expectation (a minor-version bump won't crash the cap).
  if (rc.maxOfflineQueue > 0) {
    const cap = rc.maxOfflineQueue;
    interface OfflineQueueItem {
      command?: { reject?: (err: Error) => void };
    }
    interface OfflineQueue {
      length: number;
      shift(): OfflineQueueItem | undefined;
    }
    const trimQueue = () => {
      const queue = (client as unknown as { offlineQueue?: OfflineQueue }).offlineQueue;
      if (!queue || typeof queue.shift !== 'function' || queue.length <= cap) return;
      // Drop overflow + a margin of cap/2 so we don't trim again next tick
      // for a steady-state queue hovering right at the cap.
      const dropCount = Math.floor((queue.length - cap) + cap / 2);
      const err = new Error(`Redis offline queue overflow (cap=${cap}); dropped ${dropCount} oldest commands`);
      (err as { code?: string }).code = 'REDIS_OFFLINE_QUEUE_OVERFLOW';
      let actuallyDropped = 0;
      for (let i = 0; i < dropCount; i++) {
        const item = queue.shift();
        if (!item) break;
        // Defensive: ioredis ≥ 5.x shape. If a future bump moves `.reject`
        // off `.command`, silently drop the queue entry rather than crash —
        // the caller's command will fail via its own per-request timeout.
        const rejectFn = item.command?.reject;
        if (typeof rejectFn === 'function') {
          try { rejectFn(err); } catch { /* swallow — already handling overflow */ }
        }
        actuallyDropped += 1;
      }
      if (actuallyDropped > 0 && opts.logger?.warn) {
        try {
          opts.logger.warn('redis offline queue overflow — dropped oldest commands', {
            purpose: opts.purpose, cap, dropped: actuallyDropped,
          });
        } catch { /* */ }
      }
    };
    // Trim on every reconnect tick (cheap, only fires while disconnected).
    client.on('reconnecting', trimQueue);
    // Also trim on a slow background tick so a steady stream of disconnected
    // commands eventually drops oldest without waiting for the next reconnect.
    const interval = setInterval(trimQueue, 1_000);
    interval.unref?.();
    client.once('end', () => clearInterval(interval));
  }

  const id = Symbol(`redis:${opts.purpose}`);
  const record: ClientRecord = {
    purpose: opts.purpose,
    client,
    state: {
      reconnects: 0,
      lastReadyAt: null,
      lastEvent: null,
      lastError: null,
    },
  };
  registry.set(id, record);

  // Instrument every lifecycle event. The 'error' handler is REQUIRED — without
  // a registered listener, ioredis emits 'uncaughtException' on any socket
  // error and crashes the process. Logging is best-effort (every callback
  // catches its own throws so a broken logger never escalates).
  const log = opts.logger;
  client.on('connect', () => {
    record.state.lastEvent = { at: Date.now(), kind: 'connect' };
    try { log?.info?.('redis client connected', { purpose: opts.purpose }); } catch { /* */ }
  });
  client.on('ready', () => {
    record.state.lastReadyAt = Date.now();
    record.state.lastEvent = { at: record.state.lastReadyAt, kind: 'ready' };
    // A successful ready clears the last-error so /health/redis stops
    // reporting it after recovery. The reconnect counter is a CUMULATIVE
    // signal and intentionally not reset here.
    record.state.lastError = null;
    try { log?.info?.('redis client ready', { purpose: opts.purpose, reconnects: record.state.reconnects }); } catch { /* */ }
  });
  client.on('reconnecting', (delayMs: number) => {
    record.state.reconnects += 1;
    record.state.lastEvent = { at: Date.now(), kind: 'reconnecting', delayMs };
    try { log?.warn?.('redis client reconnecting', { purpose: opts.purpose, delayMs, attempt: record.state.reconnects }); } catch { /* */ }
  });
  client.on('end', () => {
    record.state.lastEvent = { at: Date.now(), kind: 'end' };
    try { log?.info?.('redis client ended', { purpose: opts.purpose }); } catch { /* */ }
    // 'end' fires on terminal close — the client will not auto-reconnect
    // after this point. The registry entry is removed when closeAllRedisClients
    // runs, or by an explicit unregister() call below.
  });
  client.on('error', (err: Error) => {
    const msg = String(err?.message || err);
    record.state.lastError = msg;
    record.state.lastEvent = { at: Date.now(), kind: 'error', error: msg };
    try { log?.warn?.('redis client error', { purpose: opts.purpose, error: msg }); } catch { /* */ }
  });

  // Attach a removal hook on the client so callers (denylist.closeDenylist,
  // CapCache._close, …) that already quit their own client unregister cleanly
  // and the registry doesn't hold a stale entry.
  (client as unknown as { __nomikUnregister?: () => void }).__nomikUnregister = () => {
    registry.delete(id);
  };

  return client;
}

/** Snapshot every registered Redis client. Consumed by /health/redis to give
 *  operators a single read of "what's the Redis posture across this service?". */
export function getRedisClientStats(): RedisClientSnapshot[] {
  const now = Date.now();
  return Array.from(registry.values()).map(({ purpose, client, state }) => ({
    purpose,
    status: (client as unknown as { status?: string }).status ?? 'unknown',
    msSinceReady: state.lastReadyAt === null ? null : now - state.lastReadyAt,
    reconnects: state.reconnects,
    lastEvent: state.lastEvent,
    lastError: state.lastError,
  }));
}

/** Drain every registered Redis client cleanly. Wired into every *-api's
 *  graceful-shutdown `onDrain` so SIGTERM never leaks a Redis socket.
 *
 *  Strategy:
 *    1. quit() — send QUIT and wait for the server's +OK reply. This flushes
 *       in-flight commands and gives Redis a clean disconnect record.
 *    2. On quit() error (Redis already gone), fall back to disconnect() so the
 *       socket is at least closed at the OS layer.
 *    3. allSettled across every client so a slow one doesn't block the others.
 *
 *  Idempotent. Safe to call multiple times. After this returns the registry
 *  is empty; a subsequent createRedisClient() call rebuilds from scratch. */
export async function closeAllRedisClients(): Promise<void> {
  const all = Array.from(registry.values());
  registry.clear();
  await Promise.allSettled(
    all.map(async ({ client }) => {
      try {
        await client.quit();
      } catch {
        try { client.disconnect(); } catch { /* */ }
      }
    }),
  );
}

/** Unregister + close a specific client (used by modules that wrap a single
 *  Redis instance and want to drain it from their own close() method). Safe to
 *  call if the client wasn't registered. */
export async function closeRedisClient(client: Redis | null | undefined): Promise<void> {
  if (!client) return;
  const unregister = (client as unknown as { __nomikUnregister?: () => void }).__nomikUnregister;
  if (typeof unregister === 'function') unregister();
  try {
    await client.quit();
  } catch {
    try { client.disconnect(); } catch { /* */ }
  }
}
