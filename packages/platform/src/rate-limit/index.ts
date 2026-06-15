// WS-ISO G23 — per-workspace / per-principal request rate-limit middleware.
//
// State-of-the-art shape: a small middleware factory + a swap-able `RateLimitStore`
// interface. The default store is a per-instance in-memory window counter with lazy
// expiry — correct for single-instance dev and for horizontal scaling once a shared
// store (Redis-backed) is plugged in. The middleware sets the standard headers
// (X-RateLimit-Limit / X-RateLimit-Remaining / X-RateLimit-Reset) on every response
// it touches and responds with `429 Too Many Requests` + `Retry-After` on exceed.

import type { Request, Response, NextFunction, RequestHandler } from 'express';
import type { AuthzRequest } from '../authz';

export type RateLimitBy = 'workspace' | 'principal' | 'user' | 'ip';

export interface RateLimitOptions {
  // Maximum number of requests allowed in the window per resolved key.
  max: number;
  // Window size in milliseconds.
  windowMs: number;
  // Key dimension: workspace (req.ctx.workspaceId — needs workspaceContext upstream),
  // principal (req.principal.id — needs requireRole upstream), or ip (req.ip).
  by: RateLimitBy;
  // Optional store; defaults to in-memory.
  store?: RateLimitStore;
  // Optional predicate to skip the limiter for a request.
  skip?: (req: Request) => boolean;
  // Optional human-readable id for the limiter. The bucket key is
  // namespaced by this id so two `rateLimit({by:'ip',...})` instances on
  // different routes don't collide in the shared in-memory store (F-MED-3).
  // When omitted, an auto-incrementing per-instance id is assigned so EVERY
  // `rateLimit(...)` call gets its own bucket by default — the only way two
  // limiters share a bucket is when they pass the same explicit `id`.
  // Operationally: pass `id` when you want a logical bucket reused across
  // multiple route files (rare); omit it for the common per-route case.
  id?: string;
}

export interface RateLimitHit {
  count: number;
  resetAt: number; // epoch ms
}

export interface RateLimitStore {
  // Atomic increment-and-get for (key, windowMs). Implementations must give the
  // SAME resetAt for every hit in the window, then start a new window.
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
}

// Default in-memory store — Map<key, { count, resetAt }>. Expiry is lazy: a hit
// past resetAt restarts the window. Periodic cleanup not strictly needed for
// correctness, but a sweep keeps memory bounded over time.
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateLimitHit>();
  private lastSweepAt = Date.now();

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    const now = Date.now();
    if (now - this.lastSweepAt > 60_000) {
      for (const [k, v] of this.buckets) if (v.resetAt <= now) this.buckets.delete(k);
      this.lastSweepAt = now;
    }
    const cur = this.buckets.get(key);
    if (!cur || cur.resetAt <= now) {
      const fresh: RateLimitHit = { count: 1, resetAt: now + windowMs };
      this.buckets.set(key, fresh);
      return fresh;
    }
    cur.count += 1;
    return cur;
  }
}

// Process-wide default store. In-memory (per-instance) unless a service swaps in a
// shared (Redis-backed) store at boot via setDefaultRateLimitStore — required for
// correct limiting under horizontal scaling, else every replica counts independently
// and the effective limit becomes (max × replicas). Resolved per-request in the
// middleware below so a boot-time swap applies even to limiters constructed earlier.
let defaultStore: RateLimitStore = new InMemoryRateLimitStore();

/** Swap the process-wide default rate-limit store. Call once at service bootstrap
 *  (before traffic). Limiters that don't pass an explicit `store` resolve to this. */
export function setDefaultRateLimitStore(store: RateLimitStore): void {
  defaultStore = store;
}

// Auto-id source for limiters that don't pass `id`. Plain monotonic counter
// inside the process — collisions are impossible because every `rateLimit()`
// call increments before reading. Cross-process state isn't a concern: the
// default store is in-memory and per-process anyway.
let nextAutoLimiterId = 1;

function resolveKey(req: Request, by: RateLimitBy): string | null {
  const areq = req as AuthzRequest;
  if (by === 'workspace') return areq.ctx?.workspaceId ?? null;
  if (by === 'principal') return areq.principal?.id ?? null;
  // 'user' = the JWT userId set by createAuthMiddleware (no principalContext
  // required) — for accounts-api personal-scope writes that never enter a
  // workspace context (e.g. /v1/me/context-default).
  if (by === 'user') {
    const ud = (req as Request & { tokenData?: { userId?: string } }).tokenData;
    return ud?.userId ?? null;
  }
  return (req.ip || req.socket.remoteAddress || 'unknown') as string;
}

export function rateLimit(opts: RateLimitOptions): RequestHandler {
  // Resolve once per limiter instance, not per request — keeps the bucket
  // namespacing stable across the limiter's lifetime. See `id` doc above:
  // every limiter is unique unless callers explicitly opt INTO sharing by
  // passing the same `id`.
  const limiterId = opts.id ?? `auto:${nextAutoLimiterId++}`;
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // RATE_LIMIT_DISABLED — test-only seam (mirrors REDIS_DENYLIST_DISABLED).
    // The in-process HTTP smokes drive dozens of logins from one IP within
    // seconds, so per-IP limiters trip on suite SPEED, not on behavior under
    // test. Read per-request (live) so harnesses can set it without
    // import-order traps. Production never sets it; absent → limiter active.
    if (process.env.RATE_LIMIT_DISABLED === 'true') return next();
    if (opts.skip?.(req)) return next();

    const dim = resolveKey(req, opts.by);
    if (!dim) {
      // No dimension to limit on (e.g. workspace gate not yet established) — let it
      // through; upstream gates handle authorization.
      return next();
    }
    const key = `${limiterId}:${opts.by}:${dim}`;
    // Resolve the store per-request so a boot-time setDefaultRateLimitStore() swap
    // applies to limiters constructed before it (route setup vs. boot ordering).
    const store = opts.store ?? defaultStore;
    const { count, resetAt } = await store.hit(key, opts.windowMs);
    const remaining = Math.max(0, opts.max - count);
    res.setHeader('X-RateLimit-Limit', String(opts.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));

    if (count > opts.max) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(429).json({
        type: 'https://api.nomik.ai/problems/rate-limit-exceeded',
        title: 'Too Many Requests',
        status: 429,
        detail: `Rate limit exceeded: max ${opts.max} per ${opts.windowMs}ms`,
        instance: req.path,
        retryAfterSeconds: retryAfterSec
      });
      return;
    }
    next();
  };
}

// Redis-backed shared store (horizontal-scale correct) — re-exported here so the
// rate-limit surface is one import. Defined in a sibling to keep ioredis out of the
// in-memory path.
export { RedisRateLimitStore } from './redisStore';
