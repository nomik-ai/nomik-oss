// Redis-backed RateLimitStore — the shared counter that makes rate limits correct
// under horizontal scaling. The default in-memory store (see ./index) counts per
// process, so with N replicas the effective limit is (max × N) and a load-balanced
// attacker round-robins past it. This store keeps one window counter in Redis.
//
// Atomicity: a single Lua script does INCR (+ PEXPIRE on the first hit of a window)
// and reads PTTL, so concurrent requests can't race the expiry — every hit in a
// window sees the SAME resetAt, then a fresh window starts. (Plain INCR-then-EXPIRE
// has a window where a crash between the two leaves a key with no TTL.)
//
// FAIL-OPEN to a per-instance in-memory fallback: rate limiting is DoS/abuse
// protection, not security (unlike the WS11 denylist, which fails CLOSED). A Redis
// outage must not 500 every login; instead we degrade to per-replica limiting — some
// protection beats none, and availability is preserved. Disable entirely for tests
// with REDIS_RATE_LIMIT_DISABLED=true (→ pure in-memory).
import type Redis from 'ioredis';
import { createRedisClient, closeRedisClient } from '../redis/createRedisClient';
import { InMemoryRateLimitStore, type RateLimitStore, type RateLimitHit } from './index';

const KEY_PREFIX = 'ratelimit:';

// Returns { count, pttlMs }. PEXPIRE only on the first hit so the window is anchored
// to the first request, not refreshed on every hit (which would never reset).
const HIT_LUA = `
local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {c, redis.call('PTTL', KEYS[1])}
`;

export class RedisRateLimitStore implements RateLimitStore {
  private client: Redis | null;
  private readonly fallback = new InMemoryRateLimitStore();

  constructor(client?: Redis) {
    // maxRetriesPerRequest:1 — surface a Redis blip fast so `hit()` falls back to
    // in-memory rather than hanging a request. Reconnect resilience is unaffected
    // (the factory's background socket retries forever with jittered backoff).
    this.client = client ?? createRedisClient({
      purpose: 'rate-limit',
      maxRetriesPerRequest: 1,
      disabledEnvVar: 'REDIS_RATE_LIMIT_DISABLED',
    });
    // The factory registers a process-level 'error' listener (prevents an
    // unhandled-error crash); a per-instance no-op listener is belt-and-suspenders.
    this.client?.on('error', () => { /* fail-open: hit() catches and falls back */ });
  }

  async hit(key: string, windowMs: number): Promise<RateLimitHit> {
    if (!this.client) return this.fallback.hit(key, windowMs);
    try {
      const ms = String(Math.max(1, Math.floor(windowMs)));
      const res = (await this.client.eval(HIT_LUA, 1, KEY_PREFIX + key, ms)) as [number, number];
      const count = Number(res[0]);
      const pttl = Number(res[1]);
      // PTTL is -1 (no expiry) / -2 (no key) only on a race we shouldn't hit; fall
      // back to a full window so resetAt is always sane and in the future.
      const resetAt = Date.now() + (pttl >= 0 ? pttl : windowMs);
      return { count, resetAt };
    } catch {
      return this.fallback.hit(key, windowMs);
    }
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    await closeRedisClient(c);
  }
}
