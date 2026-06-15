// Redis-backed idempotency store for sendEmail. Plugs in via
// setIdempotencyStore() at service bootstrap.
//
// Goal: a double-fired send (fast double-click, retry storm, supervisor loop)
// must not deliver the same email twice. Each caller passes an
// `idempotencyKey` shaped to its flow (e.g. `verify:<userId>:<tokenSuffix>`).
// The first SET wins and the email goes out. A second SET within TTL is a
// no-op and the caller silently returns without dispatching.
//
// FAIL-OPEN: this is dedup, not security. A Redis outage must not block
// signup mail — sendEmail() catches and proceeds. Differs intentionally from
// the WS11 revocation denylist (which is fail-CLOSED because it IS security).
//
// Configuration:
//   REDIS_URL  — full URL (preferred). If unset, REDIS_HOST/PORT fallback.
//   EMAIL_IDEMPOTENCY_DISABLED=true — opt-out (every send proceeds; for tests).

import type Redis from 'ioredis';
import type { IdempotencyStore } from './index';
import { createRedisClient, closeRedisClient } from '../redis/createRedisClient';

const KEY_PREFIX = 'email:idemp:';

export class RedisIdempotencyStore implements IdempotencyStore {
  private client: Redis | null;

  constructor(client?: Redis) {
    // SOTA factory does infinite reconnect + jittered backoff. Email dedup is
    // fail-OPEN, so we still tighten `maxRetriesPerRequest` to 1 — a single
    // failure surfaces immediately and sendEmail's catch lets the send proceed.
    // The shorter per-request retry budget doesn't affect reconnect resilience
    // (the socket keeps trying forever in the background).
    this.client = client ?? createRedisClient({
      purpose: 'email-idempotency',
      maxRetriesPerRequest: 1,
      disabledEnvVar: 'EMAIL_IDEMPOTENCY_DISABLED',
    });
    this.client?.on('error', () => {
      // sendEmail's fail-open catch handles this; we just don't want the
      // ioredis EventEmitter "unhandled error" to crash the process. The
      // factory already registers a listener that prevents the crash, but
      // a per-instance listener also drops the event quietly.
    });
  }

  // SET ... NX EX semantics: write only if absent, expire after ttl.
  // Returns true when this call won the race (caller should send), false on
  // replay (caller should skip). Disabled mode always returns true.
  async reserve(key: string, ttlSeconds: number): Promise<boolean> {
    if (!this.client) return true;
    const result = await this.client.set(
      KEY_PREFIX + key,
      '1',
      'EX', Math.max(1, Math.floor(ttlSeconds)),
      'NX'
    );
    return result === 'OK';
  }

  async close(): Promise<void> {
    const c = this.client;
    this.client = null;
    await closeRedisClient(c);
  }
}
