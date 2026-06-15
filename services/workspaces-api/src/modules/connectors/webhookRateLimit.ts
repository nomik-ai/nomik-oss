// 🟡 INFRASTRUCTURE — Phase E C13: per-binding rate-limit for the
// inbound-webhook receiver.
//
// The receiver is PUBLIC-INTERNET exposed (providers POST to it without
// auth — the signature header is the only authority). A leaked or
// brute-forced binding URL becomes an inbound DoS vector — every
// signature-invalid attempt still does a PG audit-insert + NATS publish
// attempt before the receiver gives up. Capping per-binding throttles
// the cost of those failed attempts at the edge.
//
// Why not the platform's @nomik/platform/rate-limit primitive? It keys
// on `req.ctx.workspaceId` / `req.principal.id` / `req.ip` — none of
// which fit per-binding semantics on the unauthed receiver route. Per
// the LEAN doctrine (no abstraction until 3 callers), this stays a
// route-specific helper rather than extending the platform for one
// caller. Drop-in compatible token-bucket equivalent: when a third
// caller wants per-binding rate-limiting, extract.
//
// Limit choice (600/min/binding): Stripe + GitHub + Slack steady-state
// ceilings are ~10 events/sec on the largest accounts; 600/min =
// 10/sec average with burst headroom. Operators with higher
// legitimate burst rates can raise per-binding via the Triggers UI
// (Phase 2 marketplace).

import type { Request, RequestHandler } from 'express';

interface Bucket {
  count: number;
  resetAt: number; // epoch ms
}

export interface WebhookRateLimitOptions {
  /** Max hits per binding per window. Default 600 (10/sec average). */
  max?: number;
  /** Window size in ms. Default 60_000 (one minute). */
  windowMs?: number;
  /** Override the per-request bucket key (default: req.params.bindingId). The
   *  public workflow-hook route (/v1/hooks/wf/:token) keys on req.params.token —
   *  the second caller that earned this option per the LEAN doctrine note above. */
  keyOf?: (req: Request) => string | undefined;
}

/** Returns a middleware that limits POSTs to a binding (req.params.bindingId)
 *  to `max` hits per `windowMs`. Above the cap: 429 + Retry-After +
 *  problem-document body. Below the cap: standard X-RateLimit-* headers.
 *  No-op when bindingId is missing (the receiver still 400's on missing
 *  params; the limiter doesn't preempt that). */
export function webhookRateLimit(opts: WebhookRateLimitOptions = {}): RequestHandler {
  const max = opts.max ?? 600;
  const windowMs = opts.windowMs ?? 60_000;
  const buckets = new Map<string, Bucket>();

  function hit(key: string, now: number): Bucket {
    // Lazy sweep: drop expired buckets when the map grows past 1k entries.
    // Cheap heuristic; production deployments under heavier load should
    // swap for a Redis-backed store via a follow-up (matches the
    // platform's RateLimitStore pattern).
    if (buckets.size > 1000) {
      for (const [k, v] of buckets) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
    const cur = buckets.get(key);
    if (!cur || cur.resetAt <= now) {
      const fresh: Bucket = { count: 1, resetAt: now + windowMs };
      buckets.set(key, fresh);
      return fresh;
    }
    cur.count += 1;
    return cur;
  }

  return (req: Request, res, next) => {
    const key = opts.keyOf ? opts.keyOf(req) : req.params.bindingId;
    if (!key) {
      // Receiver's missing-param 400 will fire downstream — let it through.
      return next();
    }
    const now = Date.now();
    const { count, resetAt } = hit(key, now);
    const remaining = Math.max(0, max - count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAt / 1000)));

    if (count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(429).json({
        type: 'https://api.nomik.ai/problems/rate-limit-exceeded',
        title: 'Too Many Requests',
        status: 429,
        detail: `Inbound webhook rate limit exceeded: max ${max} per ${windowMs}ms per binding`,
        instance: req.path,
        retryAfterSeconds: retryAfterSec,
      });
      return;
    }
    next();
  };
}
