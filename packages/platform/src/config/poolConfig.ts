// Shared, env-driven connection-pool tuning for Postgres / Redis / NATS.
//
// Every pool knob is an env var with a SOTA default, validated at boot with zod
// and bounded so a nonsense value (PG_POOL_MAX=99999, REDIS_COMMAND_TIMEOUT_MS=abc)
// fails fast instead of silently mis-tuning a pool in production. See
// docs/specs/CONNECTION-POOLING.md for the rationale + the replica-sizing math.
//
// Defaults policy:
//   - Zero-risk improvements (application_name, keepAlive, maxUses recycling) are
//     ON by default.
//   - Timeouts that can interrupt legitimate long work (statement_timeout,
//     query_timeout, idle_in_transaction_session_timeout) default to 0 = DISABLED,
//     so enabling them is a deliberate, documented operator choice (migrations run
//     long DDL on the same pool — see the spec's migration carve-out). A value of
//     0 means "use the server/driver default" (no client-imposed cap).

import { z } from 'zod';
// Type-only — erased at compile, so this does NOT make @nomik/platform
// runtime-depend on `nats` (it stays a devDependency).
import type { ConnectionOptions } from 'nats';

// Coerced, bounded integer env. Unset/empty → default. Invalid → throws at parse.
const int = (def: number, min: number, max: number) =>
  z
    .preprocess((v) => (v === undefined || v === '' ? undefined : v), z.coerce.number().int().min(min).max(max))
    .default(def);

// Boolean env: "true"/"1" → true, "false"/"0" → false, unset → default.
// NB: handle the default INSIDE the preprocess — `z.preprocess(...).default(def)`
// passes the default boolean back through the preprocess (where `true === 'true'`
// is false), which would silently flip it.
const flag = (def: boolean) =>
  z.preprocess((v) => {
    if (v === undefined || v === '') return def;
    if (typeof v === 'boolean') return v;
    return v === 'true' || v === '1';
  }, z.boolean());

const PoolEnvSchema = z.object({
  // ── Postgres (node-postgres Pool) ──────────────────────────────────────────
  PG_POOL_MAX: int(20, 1, 500),
  PG_POOL_MIN: int(2, 0, 100),
  PG_POOL_IDLE_TIMEOUT_MS: int(30_000, 1_000, 3_600_000),
  PG_POOL_CONNECTION_TIMEOUT_MS: int(10_000, 100, 120_000),
  PG_POOL_MAX_USES: int(7_500, 0, 10_000_000), // 0 = unlimited (recycle off)
  PG_STATEMENT_TIMEOUT_MS: int(0, 0, 3_600_000), // 0 = disabled; recommend 10000 in prod (mind migrations)
  PG_QUERY_TIMEOUT_MS: int(0, 0, 3_600_000), // 0 = disabled; client-side dead-socket guard
  PG_IDLE_IN_TX_TIMEOUT_MS: int(0, 0, 3_600_000), // 0 = disabled; recommend 30000 in prod
  // Cap row-lock wait so contention fails fast (FOR UPDATE, advisory locks)
  // instead of queueing for minutes. 0 disables; SOTA prod default is 3s.
  PG_LOCK_TIMEOUT_MS: int(0, 0, 3_600_000),
  PG_KEEPALIVE: flag(true),
  PG_APPLICATION_NAME: z.string().min(1).max(63).default('agentworkspace'),

  // ── Redis (ioredis — single multiplexed connection, not a pool) ─────────────
  REDIS_MAX_RETRIES_PER_REQUEST: int(3, 0, 50),
  REDIS_COMMAND_TIMEOUT_MS: int(5_000, 0, 120_000), // 0 = disabled (driver default = wait forever)
  REDIS_CONNECT_TIMEOUT_MS: int(10_000, 100, 120_000),
  // SOTA reconnect: never give up. retryStrategy uses exponential backoff with
  // full jitter, capped at REDIS_RETRY_CAP_MS, so a multi-hour Redis outage
  // recovers transparently. The prior `times > 5 ? null : ...` policy returned
  // null (= ioredis gives up forever) after ~3s of cumulative backoff — every
  // Redis restart became a service outage until the singleton was rebuilt.
  REDIS_RETRY_BASE_MS: int(200, 50, 10_000),
  REDIS_RETRY_CAP_MS: int(30_000, 1_000, 600_000),
  // After a reconnect, ioredis can replay in-flight commands that were waiting
  // for a reply when the socket dropped. Default ON — matches the at-least-once
  // semantics every Redis caller in this codebase already tolerates (every SET
  // is idempotent, every GET is read-only).
  REDIS_AUTO_RESEND_UNFULFILLED: flag(true),
  // TCP keepalive on the Redis socket. ioredis default is OFF; SOTA leaves it ON
  // so a half-open socket (NAT timeout, LB silently dropping the conn) is
  // detected by the kernel within ~75s instead of hanging on the first command
  // until commandTimeout fires. Value = SO_KEEPALIVE initial delay in ms.
  REDIS_KEEPALIVE_MS: int(30_000, 0, 600_000), // 0 = disabled
  // Block command dispatch until Redis reports `+OK` to INFO (i.e. RDB/AOF
  // load complete). Default ON for production: after a Redis restart with a
  // large persistence file, sending commands before the server is ready makes
  // them ALL fail with LOADING errors. Off only in tests that mock Redis.
  REDIS_ENABLE_READY_CHECK: flag(true),
  // Denylist negative-cache TTL: bounds cross-process logout lag. Was 30s
  // hard-coded; SOTA 5s keeps the hot-path benefit (10k entries × 5s = sub-100/s
  // Redis QPS per service) while making operator-forced session terminate honour
  // <5s across replicas. Same-process logout is instant (revokeToken drops the
  // entry locally first).
  REDIS_DENYLIST_NEG_CACHE_TTL_MS: int(5_000, 100, 300_000),
  // Bound the in-memory offline command queue so a sustained Redis outage
  // with a high request rate can't OOM the process. When the queue size
  // exceeds this cap, new commands fail-fast (the factory routes them to the
  // fail-CLOSED / fail-OPEN policy of each call site). 0 disables the cap
  // (driver default = unbounded). Default 1000 ≈ 10s of denylist QPS at peak.
  REDIS_MAX_OFFLINE_QUEUE: int(1_000, 0, 1_000_000),

  // ── NATS (per-tenant connections, pooled in-process; consumed by the pools) ──
  NATS_MAX_RECONNECT_ATTEMPTS: int(-1, -1, 1_000_000), // -1 = infinite (server-side default)
  NATS_RECONNECT_TIME_WAIT_MS: int(2_000, 100, 120_000),
  NATS_RECONNECT_JITTER_MS: int(500, 0, 30_000),
  NATS_PING_INTERVAL_MS: int(20_000, 1_000, 600_000), // driver default 120000 is too slow for half-open detection
  NATS_MAX_PING_OUT: int(3, 1, 20),
  NATS_CONNECT_TIMEOUT_MS: int(10_000, 100, 120_000),
  NATS_POOL_MAX: int(1_000, 1, 100_000), // per-tenant connection LRU cap (matches runtime WorkspaceNatsPool's proven default)
  NATS_POOL_IDLE_TTL_MS: int(1_800_000, 10_000, 86_400_000), // evict idle tenant connections (30min — matches agent-loop idle window; < server stale window)
  // Reconnect-storm hygiene at 10k workspaces: a broker restart wakes every
  // per-workspace connection on roughly the same cadence. Without an in-process
  // concurrency cap, one runtime-api host can issue 10k handshakes/sec at the
  // recovering broker and hold its CPU. 128 in-flight × N replicas is a SOTA
  // wave that respects the broker's ~5-10k handshakes/sec ceiling while clearing
  // a 10k-workspace backlog in <2 minutes. Tune up to 512 for big iron.
  NATS_POOL_REOPEN_CONCURRENCY: int(128, 1, 4_096),
  // Suppress message echo back to the publisher's own subscriptions. Cuts
  // self-loop traffic on workspace connections where the same client both
  // publishes activity and subscribes for fan-out. Off by default in nats.js
  // — SOTA flips to ON because no caller in this repo relies on echo.
  NATS_NO_ECHO: flag(true),
});

export interface PgPoolConfig {
  max: number;
  min: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  maxUses: number; // 0 → omit (unlimited)
  statementTimeoutMs: number; // 0 → omit (disabled)
  queryTimeoutMs: number; // 0 → omit (disabled)
  idleInTransactionTimeoutMs: number; // 0 → omit (disabled)
  lockTimeoutMs: number; // 0 → omit (disabled)
  keepAlive: boolean;
  applicationName: string;
}

export interface RedisPoolConfig {
  maxRetriesPerRequest: number;
  commandTimeoutMs: number; // 0 → omit (disabled)
  connectTimeoutMs: number;
  retryBaseMs: number;
  retryCapMs: number;
  autoResendUnfulfilled: boolean;
  keepAliveMs: number; // 0 → disabled
  enableReadyCheck: boolean;
  denylistNegCacheTtlMs: number;
  maxOfflineQueue: number; // 0 → unbounded (driver default)
}

export interface NatsPoolConfig {
  maxReconnectAttempts: number;
  reconnectTimeWaitMs: number;
  reconnectJitterMs: number;
  pingIntervalMs: number;
  maxPingOut: number;
  connectTimeoutMs: number;
  poolMax: number;
  poolIdleTtlMs: number;
  poolReopenConcurrency: number;
  noEcho: boolean;
}

export interface PoolConfig {
  pg: PgPoolConfig;
  redis: RedisPoolConfig;
  nats: NatsPoolConfig;
}

let cached: PoolConfig | undefined;

/** Parse + validate pool env once (cached). Fail-fast: an out-of-range or
 *  non-numeric value throws here, at boot, with the offending var named —
 *  never a silent mis-tune discovered in production. */
export function loadPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  if (cached && env === process.env) return cached;

  const parsed = PoolEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid connection-pool env config — ${issues}`);
  }
  const e = parsed.data;

  const config: PoolConfig = {
    pg: {
      max: e.PG_POOL_MAX,
      min: e.PG_POOL_MIN,
      idleTimeoutMillis: e.PG_POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: e.PG_POOL_CONNECTION_TIMEOUT_MS,
      maxUses: e.PG_POOL_MAX_USES,
      statementTimeoutMs: e.PG_STATEMENT_TIMEOUT_MS,
      queryTimeoutMs: e.PG_QUERY_TIMEOUT_MS,
      idleInTransactionTimeoutMs: e.PG_IDLE_IN_TX_TIMEOUT_MS,
      lockTimeoutMs: e.PG_LOCK_TIMEOUT_MS,
      keepAlive: e.PG_KEEPALIVE,
      applicationName: e.PG_APPLICATION_NAME,
    },
    redis: {
      maxRetriesPerRequest: e.REDIS_MAX_RETRIES_PER_REQUEST,
      commandTimeoutMs: e.REDIS_COMMAND_TIMEOUT_MS,
      connectTimeoutMs: e.REDIS_CONNECT_TIMEOUT_MS,
      retryBaseMs: e.REDIS_RETRY_BASE_MS,
      retryCapMs: e.REDIS_RETRY_CAP_MS,
      autoResendUnfulfilled: e.REDIS_AUTO_RESEND_UNFULFILLED,
      keepAliveMs: e.REDIS_KEEPALIVE_MS,
      enableReadyCheck: e.REDIS_ENABLE_READY_CHECK,
      denylistNegCacheTtlMs: e.REDIS_DENYLIST_NEG_CACHE_TTL_MS,
      maxOfflineQueue: e.REDIS_MAX_OFFLINE_QUEUE,
    },
    nats: {
      maxReconnectAttempts: e.NATS_MAX_RECONNECT_ATTEMPTS,
      reconnectTimeWaitMs: e.NATS_RECONNECT_TIME_WAIT_MS,
      reconnectJitterMs: e.NATS_RECONNECT_JITTER_MS,
      pingIntervalMs: e.NATS_PING_INTERVAL_MS,
      maxPingOut: e.NATS_MAX_PING_OUT,
      connectTimeoutMs: e.NATS_CONNECT_TIMEOUT_MS,
      poolMax: e.NATS_POOL_MAX,
      poolIdleTtlMs: e.NATS_POOL_IDLE_TTL_MS,
      poolReopenConcurrency: e.NATS_POOL_REOPEN_CONCURRENCY,
      noEcho: e.NATS_NO_ECHO,
    },
  };

  if (env === process.env) cached = config;
  return config;
}

export const getPgPoolConfig = (): PgPoolConfig => loadPoolConfig().pg;
export const getRedisPoolConfig = (): RedisPoolConfig => loadPoolConfig().redis;
export const getNatsPoolConfig = (): NatsPoolConfig => loadPoolConfig().nats;

/**
 * Best-practice NATS connection options to spread into EVERY `connect({...})`:
 *   connect({ ...natsConnectionDefaults(), servers, name, authenticator })
 * Centralizes ping/jitter/reconnect/timeout (env-driven) so no call site has to
 * remember them. Caller fields placed AFTER the spread win (e.g. an explicit
 * `timeout` or a specific reconnect policy). Pairs with the per-tenant pool
 * bounds (`poolMax`/`poolIdleTtlMs`) which the pools apply separately.
 */
export function natsConnectionDefaults(): Partial<ConnectionOptions> {
  const n = getNatsPoolConfig();
  return {
    reconnect: true,
    maxReconnectAttempts: n.maxReconnectAttempts,
    reconnectTimeWait: n.reconnectTimeWaitMs,
    reconnectJitter: n.reconnectJitterMs,
    pingInterval: n.pingIntervalMs,
    maxPingOut: n.maxPingOut,
    timeout: n.connectTimeoutMs,
    noEcho: n.noEcho,
    // Wait until the FIRST connect succeeds before returning from connect().
    // If false, connect() resolves while the socket is still being established
    // — every early publish/subscribe queues internally, but a slow auth
    // failure surfaces silently as a permanently disconnected client. true is
    // what the pools actually want: the bootstrap callbacks fire AFTER the
    // connection is real.
    waitOnFirstConnect: true,
  };
}

// ── Redis SOTA auto-healing helpers ─────────────────────────────────────────
//
// Both helpers are pure (no I/O, no module state) so they're safe to share
// across every call site that creates a Redis client. They consume the parsed
// pool config so a hot reload of env at boot is honoured.

/**
 * Exponential backoff with full jitter, capped at REDIS_RETRY_CAP_MS. Never
 * returns null — ioredis interprets null as "give up forever", and we never
 * want that in production. A multi-hour Redis outage recovers transparently
 * the moment the socket comes back.
 *
 * Backoff schedule (default 200ms base, 30s cap):
 *   attempt 1:   0–200ms
 *   attempt 2:   0–400ms
 *   attempt 3:   0–800ms
 *   …
 *   attempt 8+:  0–30s (capped)
 *
 * Full jitter (uniform [0, base]) instead of half-jitter is the SOTA choice
 * for thundering-herd prevention — see AWS Architecture Blog
 * "Exponential Backoff And Jitter" (2015).
 */
export function redisRetryStrategy(times: number): number {
  const r = getRedisPoolConfig();
  const exp = Math.min(r.retryBaseMs * 2 ** Math.min(times - 1, 8), r.retryCapMs);
  return Math.floor(Math.random() * exp);
}

/**
 * Decide whether to reconnect AND requeue the failing command on a given
 * error. Returns:
 *   true  → reconnect; do NOT requeue (most errors)
 *   1     → reconnect AND requeue the in-flight command
 *   2     → reconnect AND requeue ALL in-flight commands
 *
 * READONLY = a primary→replica failover landed us on a read-only node;
 * requeueing all in-flight writes is the only safe response. Network errors
 * (ECONNRESET, ETIMEDOUT, EPIPE) reconnect + requeue the offending command.
 */
export function redisReconnectOnError(err: Error): boolean | 1 | 2 {
  const msg = err?.message || '';
  if (/READONLY/.test(msg)) return 2;
  if (/ECONNRESET|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN/.test(msg)) return 1;
  return false;
}
