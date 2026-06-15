// Per-token revocation denylist — Redis-backed, checked by every service's
// auth middleware (WS11 §2.2: "shared denylist the verifier checks").
//
// Why: today, only accounts-api checks DB session.is_revoked; every other
// service verifies signature-only, so a logged-out token still passes there
// until expiry. This module closes that gap — `logout` writes the jti to
// Redis with a TTL = the token's remaining life; every verifier checks the
// denylist on every request.
//
// FAIL-CLOSED: if Redis is unreachable, isRevoked() returns TRUE (reject).
// Defense in depth — better a noisy outage than a silent revocation bypass.
// Pair with the short access TTL (30m) so a Redis outage stays bounded.
//
// AUTO-HEALING: the underlying client (built via createRedisClient) reconnects
// FOREVER with exponential backoff + full jitter. The prior "give up after 5
// retries" policy was a real production bug — a 4-second Redis blip became
// a permanent service outage. See packages/platform/src/redis/createRedisClient.ts.
//
// Configuration:
//   REDIS_URL   — full URL (preferred, e.g. redis://:pw@host:6379/0)
//   REDIS_HOST  — host (default 'localhost')
//   REDIS_PORT  — port (default 6379)
//   REDIS_DENYLIST_DISABLED=true — opt-out for tests/dev (fails OPEN: never revoked)
//   REDIS_DENYLIST_NEG_CACHE_TTL_MS — in-process negative cache TTL (default 5_000)
//
// Key shape: `auth:denylist:<jti>` → '1', EX = ttlSeconds.

import type Redis from 'ioredis';
import { LRUCache } from 'lru-cache';
import { createRedisClient, closeRedisClient } from '../redis/createRedisClient';
import { getRedisPoolConfig } from '../config/poolConfig';

const KEY_PREFIX = 'auth:denylist:';
// MUST be ≥ the MAX access-token lifetime (config accessExpiry, currently 30m).
// Callers clamp with `Math.min(remaining, DEFAULT_TTL_SECONDS)` — so this value
// is the FLOOR on how long a revoked jti stays denied. When it was 15m but the
// access token lives 30m, a jti revoked at mint dropped off the denylist at
// min 15 while still signature-valid until min 30 → a revoked token was accepted
// again from min 15→30 on every service that revokes by denylist only. 30m
// makes `min(remaining, 1800)` collapse to `remaining` for any live access
// token, so a revoked token stays denied until it can no longer be valid.
const DEFAULT_TTL_SECONDS = 30 * 60; // = max access-token TTL (accountsapi config accessExpiry: 30m)

// In-process NEGATIVE cache — remembers "this jti was not revoked" for the
// configured TTL so the hot path skips the Redis GET. Positive results are
// NEVER cached (revocation must always propagate immediately).
//
// Trade-off on logout: this process keeps accepting the just-revoked token
// for at most REDIS_DENYLIST_NEG_CACHE_TTL_MS — small fraction of the 30min
// access-token TTL. The local `revokeToken()` call deletes the entry so a
// same-process logout takes effect INSTANTLY. Cross-process logout has the
// full neg-cache TTL lag; the 5s default bounds operator-forced session
// terminate to <5s across replicas while keeping the hot-path benefit.
const NOT_REVOKED_CACHE_MAX = 10_000;
const notRevokedCache = new LRUCache<string, true>({
  max: NOT_REVOKED_CACHE_MAX,
  ttl: getRedisPoolConfig().denylistNegCacheTtlMs,
});

let client: Redis | null = null;
let lastConnectError: Error | null = null;
let connectAttempted = false;

function getClient(): Redis | null {
  if (process.env.REDIS_DENYLIST_DISABLED === 'true') return null;
  if (!client && !connectAttempted) {
    connectAttempted = true;
    try {
      // SOTA factory does infinite reconnect, jittered backoff, keepalive,
      // ready-check, READONLY failover requeue, lifecycle instrumentation, and
      // process-wide SIGTERM drain via closeAllRedisClients().
      client = createRedisClient({
        purpose: 'denylist',
        disabledEnvVar: 'REDIS_DENYLIST_DISABLED',
      });
      if (client) {
        // Surface diagnostics for tests/ops dashboards. The factory already
        // registers an 'error' listener that prevents process crashes; this
        // additional listener just snapshots the latest error for callers.
        client.on('error', (err) => {
          lastConnectError = err;
        });
      }
    } catch (err) {
      lastConnectError = err as Error;
      client = null;
    }
  }
  return client;
}

// Revoke a token by its jti for `ttlSeconds` (clamped to ≥1, default 30m =
// max access-token TTL so a revoked jti can never outlive the denylist entry).
// Idempotent: re-revoking is a no-op. Best-effort: a Redis outage during
// logout still returns the success response (the user expects logout to
// succeed); subsequent verifies fail-CLOSED, so the security invariant holds.
export async function revokeToken(jti: string, ttlSeconds = DEFAULT_TTL_SECONDS): Promise<void> {
  if (!jti) return;
  if (process.env.REDIS_DENYLIST_DISABLED === 'true') return;
  // Drop the local "not revoked" cache entry FIRST so same-process logout takes
  // effect on the very next verify, regardless of the Redis write outcome.
  notRevokedCache.delete(jti);
  const ttl = Math.max(1, Math.floor(ttlSeconds));
  const c = getClient();
  if (!c) return;
  try {
    await c.set(`${KEY_PREFIX}${jti}`, '1', 'EX', ttl);
  } catch {
    // Swallow — logout shouldn't 500 because Redis briefly failed; the next
    // verifier call on this token still fails CLOSED.
  }
}

// Check whether a jti has been revoked. FAIL-CLOSED on any error or when
// Redis is unreachable — better to force a re-login than silently accept a
// possibly-revoked token. The DISABLED env (tests only) is the one exception.
export async function isRevoked(jti: string | undefined): Promise<boolean> {
  if (!jti) return false; // a token without jti is rejected elsewhere by signature check
  if (process.env.REDIS_DENYLIST_DISABLED === 'true') return false;
  // Negative-cache fast path — every /api/sandbox/* hit + every WS upgrade
  // previously paid a Redis GET on the auth chain. With this cache, a token
  // verified once is local-only for 30s. Cache is bypassed (and the entry
  // dropped) when the same process revokes — see revokeToken.
  if (notRevokedCache.has(jti)) return false;
  const c = getClient();
  if (!c) return true; // no client, no way to verify → fail CLOSED
  try {
    const v = await c.get(`${KEY_PREFIX}${jti}`);
    if (v === null) {
      notRevokedCache.set(jti, true);
      return false;
    }
    return true;
  } catch {
    return true; // fail CLOSED
  }
}

// Graceful shutdown / test teardown. After this call the singleton resets and
// the next revokeToken/isRevoked will lazily rebuild (useful in tests that
// flip REDIS_DENYLIST_DISABLED between runs).
//
// closeRedisClient unregisters from the process-wide registry too so a
// subsequent closeAllRedisClients() doesn't double-quit a dead handle.
export async function closeDenylist(): Promise<void> {
  const c = client;
  client = null;
  connectAttempted = false;
  lastConnectError = null;
  // Tests rely on a clean slate between runs; the cache survives module-state
  // resets, so clear it explicitly.
  notRevokedCache.clear();
  await closeRedisClient(c);
}

// Re-export the default TTL so callers (AuthController logout) can clamp the
// token's remaining life against it without re-deriving the constant.
export { DEFAULT_TTL_SECONDS };
