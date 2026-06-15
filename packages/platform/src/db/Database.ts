// PostgreSQL connection — reconciled from the four per-service DatabaseConnection
// copies: pooling + query + getClient + healthCheck + mapDatabaseError, with a
// default config from POSTGRES_*/DATABASE_URL so `new Database()` works with no args.

import { Pool, PoolClient, PoolConfig, QueryResultRow } from 'pg';
import type { Logger } from 'winston';
import { v4 as uuidv4 } from 'uuid';
import type { DbConfig, DbErrorCode } from '../types';
import { dbContext } from './requestContext';
import { getPgPoolConfig } from '../config/poolConfig';
import { resolveAppEnv } from '../config/serviceEnv';

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
  command: string;
  oid: number;
  fields: Array<{ name: string; dataTypeID: number }>;
}

// SQLSTATE → application error code (the workspaces 409 path depends on
// 23505 → DUPLICATE_KEY_ERROR; future gates depend on the rest).
const PG_ERROR_MAP: Record<string, DbErrorCode> = {
  '23505': 'DUPLICATE_KEY_ERROR',
  '23503': 'FOREIGN_KEY_VIOLATION',
  '23502': 'NOT_NULL_VIOLATION',
  '23514': 'CHECK_VIOLATION',
  '42703': 'UNDEFINED_COLUMN',
  '42P01': 'UNDEFINED_TABLE',
  '42601': 'SYNTAX_ERROR',
  '08006': 'CONNECTION_FAILURE',
  '57P01': 'ADMIN_SHUTDOWN',
  '53300': 'TOO_MANY_CONNECTIONS'
};

// Build a DbConfig from POSTGRES_* env (with DB_* / DATABASE_URL fallback) when
// a service constructs `new Database()` with no explicit config.
function configFromEnv(): DbConfig {
  const host = process.env.POSTGRES_HOST || process.env.DB_HOST || 'localhost';
  const port = parseInt(process.env.POSTGRES_PORT || process.env.DB_PORT || '15432', 10);
  const database = process.env.POSTGRES_DB || process.env.DB_NAME || 'postgres';
  const user = process.env.POSTGRES_USER || process.env.DB_USER || 'postgres';
  const password = process.env.POSTGRES_PASSWORD || process.env.DB_PASSWORD || 'postgres';
  // Only honor an explicit DATABASE_URL; don't synthesize one (a synthesized url
  // would shadow the discrete fields the caller passed).
  return {
    host,
    port,
    database,
    user,
    username: user,
    password,
    url: process.env.DATABASE_URL,
    searchPath: process.env.DB_SEARCH_PATH || process.env.POSTGRES_SCHEMA
  };
}

export class Database {
  private pool: Pool;
  private logger: Logger;
  private isConnected = false;
  // ── Continuous-reconnect watchdog ─────────────────────────────────────────
  // pg.Pool transparently reconnects on demand (next acquire opens a fresh
  // socket), but our `isConnected` flag is only set once at boot. If PG dies
  // and recovers, /health/db keeps reporting `isConnected: false` forever —
  // operators see a false-negative outage long after PG is back.
  //
  // Triggers (any of):
  //   • pool 'error' event on an idle connection + pool now empty
  //   • CONSECUTIVE_ACQUIRE_FAIL_THRESHOLD acquire failures in a row
  //     (catches the "PG dies fast" path where no idle-error fires first)
  //
  // The watchdog runs on a 5s interval whenever `isConnected` is false,
  // probing SELECT 1 with a 2s timeout. On success, it flips the flag back
  // and clears itself. .unref()'d so it never holds the process open.
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private watchdogProbeInflight = false;
  private consecutiveAcquireFailures = 0;
  private static readonly CONSECUTIVE_ACQUIRE_FAIL_THRESHOLD = 3;
  // Public for callers that read connection details (e.g. runtime-api).
  public readonly config: { database: DbConfig };

  // Scoped-client LEAK GUARD. A scoped client (acquireScopedClient) is held only for one request/
  // transaction; the HTTP middleware releases on res finish/close and the WS auth/existence checks
  // release immediately — NOTHING legitimately holds one for minutes. So a client held past
  // SCOPED_CLIENT_MAX_HOLD_MS is a LEAK (a handler that hung after a write — its res never finished,
  // its release never ran — or an abandoned/killed client). Such leaks accumulate to PG_POOL_MAX and
  // wedge the pool: every later acquire fails → "Failed to open principal context" 500s until restart
  // (TL-workspaces-api-db-pool-leak-on-hung-runInWorkspace). The reaper DESTROYS over-held clients so
  // the pool self-heals. OPT-IN per service via env (default 0 = OFF — services not verified leak-free
  // are untouched). SCOPED_CLIENT_TRACE=1 additionally captures the acquire call-site for the log so
  // the leaking PATH can be fixed at source.
  private static readonly SCOPED_MAX_HOLD_MS = Number(process.env.SCOPED_CLIENT_MAX_HOLD_MS || 0);
  private static readonly SCOPED_TRACE = process.env.SCOPED_CLIENT_TRACE === '1';
  private static readonly SCOPED_TRACK = Database.SCOPED_MAX_HOLD_MS > 0 || Database.SCOPED_TRACE;
  private readonly scopedTrace = new Map<PoolClient, { at: number; site?: string }>();

  constructor(config: DbConfig | undefined, logger: Logger) {
    const cfg = config ?? configFromEnv();
    this.config = { database: cfg };
    this.logger = logger;

    // Env-driven pool tuning (PG_POOL_*, PG_*_TIMEOUT_MS, …) with sane defaults;
    // an explicit DbConfig field still wins. See config/poolConfig.ts + the spec.
    const pg = getPgPoolConfig();

    const poolTuning: PoolConfig = {
      ssl: cfg.ssl ? { rejectUnauthorized: false } : undefined,
      max: cfg.maxConnections ?? pg.max,
      min: pg.min,
      idleTimeoutMillis: cfg.idleTimeoutMillis ?? pg.idleTimeoutMillis,
      connectionTimeoutMillis: cfg.connectionTimeoutMillis ?? pg.connectionTimeoutMillis,
      keepAlive: pg.keepAlive,
      // Names the connection in pg_stat_activity so a leaked/hot pool is debuggable.
      application_name: pg.applicationName,
      // Recycle a connection after N uses — bounds backend memory growth + lets
      // load rebalance across replicas after autoscale. 0 = off.
      ...(pg.maxUses > 0 ? { maxUses: pg.maxUses } : {}),
      // Runaway-query / dead-socket guards. OFF by default (0) because migrations
      // run long DDL on this same pool; enable in prod with the carve-out in the
      // spec. statement_timeout = server-side (cancels the query, session lives);
      // query_timeout = client-side (gives up on a half-open socket the server
      // can't be reached to cancel). Both matter — see the spec.
      ...(pg.statementTimeoutMs > 0 ? { statement_timeout: pg.statementTimeoutMs } : {}),
      ...(pg.queryTimeoutMs > 0 ? { query_timeout: pg.queryTimeoutMs } : {}),
      ...(pg.idleInTransactionTimeoutMs > 0
        ? { idle_in_transaction_session_timeout: pg.idleInTransactionTimeoutMs }
        : {}),
      // SOTA Phase 3 (2026-05-30): lock_timeout fails a query fast when a row
      // lock can't be acquired in time, instead of queueing for minutes
      // behind a hung transaction. 0 disables (default); 3000ms recommended
      // in prod via PG_LOCK_TIMEOUT_MS.
      ...(pg.lockTimeoutMs > 0 ? { lock_timeout: pg.lockTimeoutMs } : {}),
      // Pin the schema search_path for every pooled connection (WS-ISO: one DB,
      // schema-per-domain). `public` is kept last so shared objects still resolve.
      ...(cfg.searchPath ? { options: `-c search_path=${cfg.searchPath},public` } : {})
    };

    // A connection string (DATABASE_URL) takes precedence over discrete fields.
    const poolConfig: PoolConfig = cfg.url
      ? { connectionString: cfg.url, ...poolTuning }
      : {
          host: cfg.host,
          port: cfg.port,
          database: cfg.database,
          user: cfg.user ?? cfg.username,
          password: cfg.password,
          ...poolTuning
        };

    this.pool = new Pool(poolConfig);

    this.pool.on('error', (err) => {
      this.logger.error('Database pool error', {
        error: err.message,
        totalCount: this.pool.totalCount,
        idleCount: this.pool.idleCount,
        waitingCount: this.pool.waitingCount
      });
      // SOTA auto-heal: when an idle pooled client errors AND the pool is now
      // empty, PG is likely down. Flip isConnected so /health/db reports the
      // outage immediately + start the watchdog that flips it back the moment
      // PG accepts SELECT 1 again. Without this, /health/db lags the actual
      // recovery by the boot probe's lifetime (i.e. forever).
      if (this.pool.totalCount === 0) {
        this.isConnected = false;
        this.startWatchdog();
      }
    });

    // Scoped-client leak REAPER (opt-in: SCOPED_CLIENT_MAX_HOLD_MS > 0). Periodically DESTROY any
    // scoped client checked out longer than the threshold — by construction a leak (no legit holder
    // keeps one that long), so destroying it reclaims the pool slot before the pool wedges at max. A
    // genuinely-busy connection mid-query is fine to destroy: `release(true)` tears down the socket;
    // the (hung/abandoned) holder is already not coming back. WARN-logged with the call-site (when
    // SCOPED_CLIENT_TRACE=1) so the leaking path is fixable at source. .unref()'d.
    if (Database.SCOPED_MAX_HOLD_MS > 0) {
      const interval = Math.max(5_000, Math.min(30_000, Math.floor(Database.SCOPED_MAX_HOLD_MS / 2)));
      const reaper = setInterval(() => {
        const now = Date.now();
        for (const [client, { at, site }] of this.scopedTrace) {
          const ageMs = now - at;
          if (ageMs <= Database.SCOPED_MAX_HOLD_MS) continue;
          this.scopedTrace.delete(client);
          this.logger.warn?.('SCOPED-CLIENT-REAPED (leak — held past max, destroying to protect the pool)', {
            ageMs, maxHoldMs: Database.SCOPED_MAX_HOLD_MS,
            totalCount: this.pool.totalCount, idleCount: this.pool.idleCount, waitingCount: this.pool.waitingCount,
            site: site ?? '(set SCOPED_CLIENT_TRACE=1 for the acquire call-site)',
          });
          try { client.release(true); } catch { /* already gone — tolerate */ }
        }
      }, interval);
      reaper.unref?.();
    }
  }

  /** Continuous-reconnect watchdog. Runs every 5s while `isConnected=false`,
   *  attempts a 2s SELECT 1, flips back on success. Self-stopping. */
  private startWatchdog(): void {
    if (this.watchdogTimer) return; // already running
    const interval = setInterval(() => {
      void this.watchdogProbe();
    }, 5_000);
    interval.unref?.();
    this.watchdogTimer = interval;
  }

  private async watchdogProbe(): Promise<void> {
    if (this.isConnected) {
      // Already recovered (a normal query landed first); shut the watchdog off.
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      return;
    }
    if (this.watchdogProbeInflight) return;
    this.watchdogProbeInflight = true;
    try {
      // 2s timeout via Promise.race — the pool's own connectionTimeoutMillis
      // is 10s by default, too slow for a 5s watchdog cadence.
      await Promise.race([
        this.pool.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('watchdog probe timeout')), 2_000)),
      ]);
      this.isConnected = true;
      this.consecutiveAcquireFailures = 0; // clean slate on recovery
      this.logger.info?.('database watchdog: pool recovered (SELECT 1 succeeded)');
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
    } catch (err) {
      // Stay disconnected; next tick retries. Log at debug to avoid spam — a
      // long outage would otherwise emit one warn per 5s.
      this.logger.debug?.('database watchdog: probe still failing', { error: String((err as Error)?.message || err) });
    } finally {
      this.watchdogProbeInflight = false;
    }
  }

  // Verify connectivity (used at service boot by auth/agent/workspace).
  //
  // P1.11 / D-OBS-9 retry-with-backoff: a fresh deploy can race the DB —
  // app boots ~ms after the Postgres container starts, before PG accepts
  // connections. Without retry, every service in the stack crashes with
  // ECONNREFUSED and the orchestrator restarts them in a hot loop until PG
  // catches up. Bounded retry (default 30s, configurable via env) collapses
  // that race into a few warn-level boot logs.
  async connect(): Promise<void> {
    const maxMs = Number(process.env.DB_CONNECT_MAX_MS ?? 30_000);
    const startedAt = Date.now();
    let attempt = 0;
    let delay = 250;
    // Bail on the SECOND form of failure ("DB up but credentials wrong" /
    // "DB up but database missing") immediately — retrying those just hides
    // a config bug behind a 30s timeout. Only ECONNREFUSED / ETIMEDOUT /
    // ENOTFOUND mean "not up yet"; anything else is a permanent shape error.
    const TRANSIENT = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET']);
    for (;;) {
      attempt += 1;
      try {
        // SOTA leak fix: ALWAYS release the boot-probe client, even when the
        // probe query throws AFTER connect() resolved (a server killed mid-
        // handshake, a SELECT NOW() that ran into statement_timeout, …). The
        // prior code released only on success — under racy startup conditions
        // the pool slowly leaked one client per restart attempt until exhaustion.
        const client = await this.pool.connect();
        try {
          const result = await client.query('SELECT NOW() as connected_at, version() as postgres_version');
          this.logger.info('Database connected successfully', {
            connectedAt: result.rows[0].connected_at,
            postgresVersion: result.rows[0].postgres_version,
            totalConnections: this.pool.totalCount,
            attempt,
          });
          this.isConnected = true;
          // D50 — assert the request-path role is least-privilege so FORCE RLS engages.
          // Reuse the boot-probe client (no extra pool acquire → no deadlock at pool max=1).
          await this.assertLeastPrivilege(client);
        } finally {
          client.release();
        }
        return;
      } catch (error: any) {
        const code = error?.code as string | undefined;
        const elapsed = Date.now() - startedAt;
        const isTransient = code !== undefined && TRANSIENT.has(code);
        if (!isTransient || elapsed >= maxMs) {
          this.logger.error('Failed to connect to database', {
            error: error.message, code, attempt, elapsedMs: elapsed,
          });
          throw new Error(`Database connection failed: ${error.message}`);
        }
        this.logger.warn('Database not ready yet, retrying', {
          attempt, code, elapsedMs: elapsed, nextDelayMs: delay,
        });
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 3_000);
      }
    }
  }

  async query<T extends QueryResultRow = any>(text: string, params?: any[]): Promise<QueryResult<T>> {
    const queryId = uuidv4();
    const startTime = Date.now();
    // Under a request/job workspace context, run on its GUC-bound connection so
    // RLS applies; otherwise use the pool (migrations, auth/identity lookups).
    const runner = dbContext.getStore()?.client ?? this.pool;
    try {
      const result = await runner.query<T>(text, params);
      // SOTA hardening (2026-05-30): every successful query is proof-of-life
      // that PG is reachable through the pool, so:
      //   • reset the consecutive-acquire-failure counter
      //   • flip isConnected=true if it was false (services that use lazy
      //     connect without calling Database.connect() at boot — runtime-api,
      //     workspaces-api — flip into the healthy state at first query
      //     instead of staying 503 forever per /health/db)
      this.consecutiveAcquireFailures = 0;
      if (!this.isConnected) this.isConnected = true;
      this.logger.debug('Database query completed', {
        queryId,
        duration: Date.now() - startTime,
        rowCount: result.rowCount,
        command: result.command
      });
      return result as unknown as QueryResult<T>;
    } catch (error: any) {
      this.recordAcquireFailureIfNetworkClass(error);
      this.logger.error('Database query failed', {
        queryId,
        duration: Date.now() - startTime,
        error: error.message,
        code: error.code,
        detail: error.detail,
        hint: error.hint,
        query: text.substring(0, 200) + (text.length > 200 ? '...' : '')
      });
      throw Database.mapDatabaseError(error);
    }
  }

  /** Track consecutive acquire/network failures so the watchdog can trigger
   *  even when PG dies fast (no idle-connection error event fires first).
   *  Only counts network-class failures — SQL errors (constraint violations,
   *  bad statements) are healthy queries against a healthy DB and must not
   *  trip the watchdog. */
  private recordAcquireFailureIfNetworkClass(error: { code?: string; message?: string }): void {
    const code = error?.code;
    const msg = error?.message || '';
    const NETWORK_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EPIPE', '08006', '08003', '08001', '57P01']);
    const isNetwork = (code && NETWORK_CODES.has(code))
      || /Connection terminated|Client has encountered|timeout exceeded when trying to connect/i.test(msg);
    if (!isNetwork) return;
    this.consecutiveAcquireFailures += 1;
    if (this.consecutiveAcquireFailures >= Database.CONSECUTIVE_ACQUIRE_FAIL_THRESHOLD && this.isConnected) {
      this.isConnected = false;
      this.logger.warn?.('database watchdog: consecutive acquire failures hit threshold; starting probe loop', {
        consecutiveFailures: this.consecutiveAcquireFailures,
      });
      this.startWatchdog();
    }
  }

  // Raw pooled client (caller is responsible for release()). Inside a request/job
  // workspace context, returns the GUC-bound connection so legacy `getClient/release`
  // patterns transparently run under RLS; release() is a no-op there (the middleware
  // owns the lifecycle) — methods proxy onto the real client so .query etc. still bind
  // to the right `this`.
  async getClient(): Promise<PoolClient> {
    const ctx = dbContext.getStore();
    if (ctx?.client) {
      const real = ctx.client;
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'release') return () => {};
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        }
      });
    }
    return this.pool.connect();
  }

  // Check out a pooled connection and bind it to a workspace/principal RLS context
  // (WS-ISO). The tenant GUCs are SESSION-scoped (`set_config(..., false)`): the
  // stack runs direct PG, so a pooled connection is held for the whole checkout and
  // the GUC survives across statements until releaseScopedClient resets it. The
  // caller MUST release it via releaseScopedClient so the GUC is reset and the
  // connection never leaks workspace context to the next borrower.
  async acquireScopedClient(ctx: { workspaceId?: string; principalId?: string; label?: string }): Promise<PoolClient> {
    const client = await this.pool.connect();
    // R10 — collapse 2 round-trips into 1. Each set_config is a separate query; on a
    // localhost dev box ~0.3-0.5ms RT each (so 4 RTs per request from acquire+release
    // = ~1.2-2ms fixed tax baseline); over WAN/staging the same pattern is 5-15ms.
    // PostgreSQL evaluates the SELECT-list left-to-right so both GUCs are set in one
    // protocol round-trip. Returns one row [workspace, principal] which we discard.
    await client.query(
      `SELECT set_config('app.current_workspace', $1, false), set_config('app.current_principal', $2, false)`,
      [ctx.workspaceId ?? '', ctx.principalId ?? ''],
    );
    if (Database.SCOPED_TRACK) {
      // Prefer the caller's label (e.g. the HTTP route from the middleware) — it names the LEAKING
      // PATH directly. Async stacks are erased at the await boundary (a captured stack is just
      // `processTicksAndRejections`), so fall back to one only when explicitly tracing.
      const site = ctx.label || (Database.SCOPED_TRACE ? (new Error().stack || '').split('\n').slice(2, 8).map((l) => l.trim()).join(' <- ') : undefined);
      this.scopedTrace.set(client, { at: Date.now(), site });
    }
    return client;
  }

  async releaseScopedClient(client: PoolClient): Promise<void> {
    if (Database.SCOPED_TRACK) this.scopedTrace.delete(client);
    try {
      // R10 — same single-round-trip reset, session-scoped to match acquireScopedClient
      // so the reset reaches the same backend the GUC was set on.
      await client.query(
        `SELECT set_config('app.current_workspace', '', false), set_config('app.current_principal', '', false)`,
      );
      client.release();
    } catch (err) {
      // SOTA correctness fix: if the GUC reset fails (broken socket mid-reset,
      // statement_timeout firing, lock_timeout, …), the connection still has
      // the prior workspace's app.current_workspace bound at the session level.
      // Returning it to the pool would let the NEXT borrower run queries
      // under the prior workspace's RLS — silent cross-tenant leak.
      //
      // Destroy the socket instead. pg.Pool opens a fresh one on the next
      // acquire; the bounded cost is one connection-establishment per actual
      // reset failure (vanishingly rare in normal operation).
      this.logger.warn?.('scoped client GUC reset failed — destroying connection to prevent stale context leak', {
        error: String((err as Error)?.message || err),
      });
      try { client.release(true); } catch { /* release(true) shouldn't throw, but tolerate */ }
    }
  }

  // Run a unit of work under a workspace/principal RLS context (jobs, tests, the
  // HTTP middleware). Binds a connection, stashes it in the AsyncLocalStorage so
  // every db.query inside `fn` runs on it under RLS, then resets + releases. The
  // session-scoped GUC bound by acquireScopedClient survives across every statement
  // in `fn` on the pinned direct-PG connection; an explicit db.transaction inside fn
  // runs on the same client and keeps the GUC.
  async runInWorkspace<T>(
    ctx: { workspaceId?: string; principalId?: string },
    fn: () => Promise<T>
  ): Promise<T> {
    const client = await this.acquireScopedClient(ctx);
    try {
      return await dbContext.run({ client, ...ctx }, fn);
    } finally {
      await this.releaseScopedClient(client);
    }
  }

  // Run a unit of work in a transaction with rollback-on-error (BEGIN/COMMIT/ROLLBACK).
  // Inside a request/job workspace context, the transaction runs ON the GUC-bound
  // connection (so FORCEd RLS still sees app.current_workspace inside the txn) and is
  // NOT released here — the middleware owns the connection lifecycle. Outside a
  // context, a fresh pool client is borrowed and released as before.
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const ctx = dbContext.getStore();
    const owns = !ctx?.client;
    const client = ctx?.client ?? (await this.pool.connect());
    // When `owns=false` (transaction runs inside runInWorkspace's scoped
    // client), a ROLLBACK failure leaves the client wedged but we don't
    // destroy it HERE — the destroy cascades correctly:
    //   1. We re-throw the original error
    //   2. runInWorkspace's finally calls releaseScopedClient
    //   3. releaseScopedClient's set_config reset will fail on the wedged
    //      connection → destroys it via release(true)
    // Documented here so a future maintainer doesn't add a defensive
    // release(true) and accidentally destroy the middleware's still-live
    // client when only a savepoint failed mid-sequence.
    let rollbackFailed = false;
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // SOTA correctness fix: catch ROLLBACK failures so the ORIGINAL error
      // surfaces to the caller (the rollback-failed surface is a derived
      // failure, not the root cause). If ROLLBACK itself throws (socket dead,
      // statement_timeout, …), the client is still in IDLE_IN_TRANSACTION
      // from Postgres' POV — returning it to the pool would mean the next
      // borrower opens a query under our half-finished transaction. Destroy
      // the socket so a fresh one is opened on the next acquire.
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        rollbackFailed = true;
        this.logger.warn?.('transaction ROLLBACK failed — connection will be destroyed', {
          rollbackError: String((rbErr as Error)?.message || rbErr),
          originalError: String((error as Error)?.message || error),
        });
      }
      throw error;
    } finally {
      if (owns) {
        try { client.release(rollbackFailed); } catch { /* tolerate */ }
      }
    }
  }

  getPoolStats() {
    return {
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
      activeConnections: this.pool.totalCount - this.pool.idleCount,
      isConnected: this.isConnected
    };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const result = await this.query('SELECT 1 as health_check');
      return result.rowCount === 1;
    } catch (error) {
      this.logger.error('Database health check failed', { error });
      return false;
    }
  }

  // Sandbox alias for healthCheck. runtime-api probes its primary pool via
  // testConnection() (not connect()), so the D50 least-privilege guard must run
  // here too — otherwise it's inert for runtime-api and a superuser regression
  // would pass silently. Run-once + opt-in flag make this a no-op everywhere else.
  async testConnection(): Promise<boolean> {
    const ok = await this.healthCheck();
    if (ok) await this.assertLeastPrivilege();
    return ok;
  }

  // D50 — assert the request-path role is NOT superuser / NOT BYPASSRLS, so FORCE
  // RLS actually engages (a privileged role makes every policy inert → silent
  // cross-tenant leak). Opt-in per pool via assertLeastPrivilege so superuser /
  // migration / seed / cross-tenant-reader pools are unaffected. Runs at most once
  // per pool; callable from connect() (services that use it) and testConnection()
  // (runtime-api). Throws — refusing boot — only when DB_ENFORCE_LEAST_PRIVILEGE=1;
  // otherwise warns. Pass the boot-probe client to avoid an extra pool acquire.
  private leastPrivilegeChecked = false;
  private async assertLeastPrivilege(client?: { query: Pool['query'] }): Promise<void> {
    if (!this.config.database.assertLeastPrivilege || this.leastPrivilegeChecked) return;
    this.leastPrivilegeChecked = true;
    const q = client ?? this.pool;
    const role = await q.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    const r = role.rows[0];
    if (r && (r.rolsuper || r.rolbypassrls)) {
      const msg = `DB role '${r.rolname}' is superuser/BYPASSRLS — FORCE RLS is INERT, tenant isolation NOT enforced (D50). Run the app as a least-privilege role (agentworkspace_app).`;
      // FAIL-CLOSED in deployed tiers. A superuser/BYPASSRLS request-path role is a
      // tenant-isolation breach, not a warning: every RLS policy is silently inert, so
      // ONE missing `WHERE workspace_id` leaks cross-tenant. In staging/production we
      // refuse to boot regardless of the flag (staging IS production — same data). The
      // DB_ENFORCE_LEAST_PRIVILEGE=1 escape hatch can still force-enforce in dev (e.g.
      // a local rehearsal of the prod role), but it can no longer DOWNGRADE a deployed
      // tier to warn-only. Dev stays warn-only so a superuser local PG doesn't block work.
      const { appEnv } = resolveAppEnv();
      const isDeployed = appEnv === 'staging' || appEnv === 'production';
      const enforce = isDeployed || process.env.DB_ENFORCE_LEAST_PRIVILEGE === '1';
      if (enforce) {
        // No pg error code → connect()'s catch treats it as permanent (no retry); the
        // service exits, Coolify health-fails, the deploy rolls back. testConnection()
        // rejects → the boot sequence aborts the same way.
        throw new Error(`REFUSING TO BOOT: ${msg}`);
      }
      this.logger.warn('db.least-privilege.violation', { role: r.rolname, enforced: false });
    } else if (r) {
      this.logger.info('db.least-privilege.ok', { role: r.rolname });
    }
  }

  // ── Fleet-wide authz cache invalidation via PG LISTEN/NOTIFY ─────────────
  // The authz LRU caches (principalByUserCache, membershipCache) live in EACH
  // *-api process's memory. When a workspaces-api request mutates membership,
  // the local LRU is invalidated synchronously — but every OTHER *-api process
  // (agents-api, accounts-api, runtime-api) still holds the prior cached row
  // until TTL (up to 60s). That's a security regression on demote/remove.
  //
  // PG LISTEN/NOTIFY is the lean cross-process channel: uses the existing PG
  // connection (no new NATS account routing, no Redis dep), is delivered
  // in-DB so it can't drift from the underlying state, and is fire-and-forget
  // (pg_notify is non-blocking). One LISTEN client per *-api process.
  //
  // Payload shape: JSON `{kind: 'membership', workspaceId, principalId}` or
  // `{kind: 'principal', userId}`. Subscribers translate to the right LRU
  // invalidate call. Unrecognized kinds are dropped (forward-compat).
  private listenClient: PoolClient | null = null;
  private listenCallbacks = new Set<(kind: string, payload: any) => void>();

  notifyAuthzInvalidate(kind: 'membership' | 'principal' | 'killswitch', payload: Record<string, string>): void {
    // Fire-and-forget — a failed NOTIFY must not block the request. Use the pool
    // (no need for a dedicated client) since pg_notify is single-statement.
    const json = JSON.stringify({ kind, ...payload });
    void this.pool.query(`SELECT pg_notify('authz_invalidate', $1)`, [json]).catch((err) => {
      this.logger.warn?.('authz invalidate notify failed', { kind, error: String(err?.message || err) });
    });
  }

  private async getListenClient(): Promise<PoolClient> {
    // Direct PG: a checked-out pool connection is session-lifetime, so LISTEN holds
    // it for the process lifetime and notifications arrive normally.
    return this.pool.connect();
  }

  async subscribeAuthzInvalidate(cb: (kind: string, payload: any) => void): Promise<void> {
    this.listenCallbacks.add(cb);
    if (this.listenClient) return; // already subscribed
    const client = await this.getListenClient();
    client.on('notification', (msg) => {
      if (msg.channel !== 'authz_invalidate' || !msg.payload) return;
      try {
        const parsed = JSON.parse(msg.payload);
        if (typeof parsed?.kind !== 'string') return;
        for (const fn of this.listenCallbacks) {
          try { fn(parsed.kind, parsed); } catch { /* one bad subscriber must not silence others */ }
        }
      } catch { /* malformed payload — drop */ }
    });
    client.on('error', (err) => {
      this.logger.warn?.('authz listen client error', { error: String((err as Error)?.message || err) });
    });
    // SOTA leak fix: if the LISTEN itself throws (broken connection between
    // pool.connect resolving and the LISTEN statement, role lacks LISTEN
    // privilege, …), destroy the client and surface the failure. Prior code
    // assigned `this.listenClient = client` BEFORE the LISTEN, then if LISTEN
    // threw, the client was leaked AND `this.listenClient` held a dead handle
    // that close() would later try to release.
    try {
      await client.query('LISTEN authz_invalidate');
      this.listenClient = client;
    } catch (err) {
      try { client.release(true); } catch { /* */ }
      this.logger.error?.('subscribeAuthzInvalidate: LISTEN failed; subscription not active', {
        error: String((err as Error)?.message || err),
      });
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.listenClient) {
      try { await this.listenClient.query('UNLISTEN authz_invalidate'); } catch { /* */ }
      try { this.listenClient.release(); } catch { /* */ }
      this.listenClient = null;
    }
    // SOTA shutdown bound: pool.end() drains every in-flight query before
    // resolving. Under heavy traffic with a 3-5s graceful-shutdown deadline,
    // a single slow query can hold the entire process past the deadline.
    // Race against a 2s timeout so the shutdown stays predictable; the next
    // process restart will reclaim any leaked socket via TCP timeout.
    await Promise.race([
      this.pool.end(),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]);
    this.isConnected = false;
    this.logger.info('Database connection pool closed');
  }

  // Map a PostgreSQL error to a stable application error (code on .code).
  static mapDatabaseError(error: any): Error {
    const mappedCode: DbErrorCode = PG_ERROR_MAP[error?.code] ?? 'DATABASE_ERROR';
    const mappedError = new Error(error?.message ?? 'Database error');
    (mappedError as any).code = mappedCode;
    (mappedError as any).originalCode = error?.code;
    (mappedError as any).detail = error?.detail;
    (mappedError as any).hint = error?.hint;
    return mappedError;
  }
}
