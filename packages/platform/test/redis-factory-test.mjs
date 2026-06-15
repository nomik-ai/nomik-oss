#!/usr/bin/env node
// Contract tests for the SOTA Redis client factory.
//
// Verifies the auto-heal claims made in Phases 1+3:
//   • retryStrategy NEVER returns null (Phase 1 — was a real prod bug)
//   • redisReconnectOnError classifies READONLY / network errors correctly
//   • registry tracks every client created via createRedisClient
//   • closeAllRedisClients drains the registry idempotently
//   • disabled env returns null (factory honors fail-CLOSED opt-out)
//
//   pnpm --filter @nomik/platform run test:redis-factory

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  redisRetryStrategy,
  redisReconnectOnError,
  createRedisClient,
  getRedisClientStats,
  closeAllRedisClients,
} from '@nomik/platform';

test('redisRetryStrategy never returns null (infinite reconnect)', () => {
  // The headline Phase 1 bug was `times > 5 ? null : ...` — ioredis interprets
  // null as "give up forever". Verify our SOTA replacement returns a finite
  // number even at extreme attempt counts.
  for (const attempt of [1, 5, 10, 50, 1000, 1_000_000]) {
    const delay = redisRetryStrategy(attempt);
    assert.equal(typeof delay, 'number', `attempt ${attempt}: must return number`);
    assert.ok(delay >= 0, `attempt ${attempt}: delay must be non-negative`);
    assert.ok(Number.isFinite(delay), `attempt ${attempt}: delay must be finite`);
  }
});

test('redisRetryStrategy caps at REDIS_RETRY_CAP_MS (default 30s)', () => {
  // With full jitter [0, base], the highest possible value at attempt ≥ 9 is
  // the cap. Sample many times so we observe the upper end of the jitter.
  let observedMax = 0;
  for (let i = 0; i < 100; i++) {
    observedMax = Math.max(observedMax, redisRetryStrategy(20));
  }
  assert.ok(observedMax <= 30_000, `observed max ${observedMax} must be ≤ 30000ms`);
});

test('redisReconnectOnError requeues writes on READONLY (replica failover)', () => {
  const r = redisReconnectOnError(new Error('READONLY You can\'t write against a read only replica.'));
  assert.equal(r, 2, 'READONLY must return 2 (reconnect + requeue all)');
});

test('redisReconnectOnError requeues on transient network errors', () => {
  for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']) {
    const r = redisReconnectOnError(new Error(`connect ${code} 127.0.0.1:6379`));
    assert.equal(r, 1, `${code} must return 1 (reconnect + requeue command)`);
  }
});

test('redisReconnectOnError returns false on unknown errors', () => {
  const r = redisReconnectOnError(new Error('something completely different'));
  assert.equal(r, false, 'unknown error must return false (no special handling)');
});

test('createRedisClient honours disabledEnvVar (fail-CLOSED opt-out)', () => {
  process.env.REDIS_TEST_DISABLED = 'true';
  try {
    const client = createRedisClient({
      purpose: 'denylist',
      disabledEnvVar: 'REDIS_TEST_DISABLED',
    });
    assert.equal(client, null, 'disabled env must return null');
  } finally {
    delete process.env.REDIS_TEST_DISABLED;
  }
});

test('createRedisClient registers + closeAllRedisClients drains', async () => {
  // We can't actually connect to Redis in this isolated unit test, but we can
  // verify the registry mechanics: client appears in stats, close drains it.
  // Use REDIS_HOST=127.0.0.1:0 (intentional unreachable) so the client builds
  // without an active connection; ioredis lazily attempts to connect.
  const orig = process.env.REDIS_HOST;
  process.env.REDIS_HOST = '127.0.0.1';
  process.env.REDIS_PORT = '0'; // unreachable on purpose
  try {
    const client = createRedisClient({ purpose: 'denylist' });
    assert.notEqual(client, null, 'factory must return a client');
    // Silence the error listener for the unreachable target.
    client.on('error', () => {});

    const stats = getRedisClientStats();
    assert.ok(stats.length >= 1, 'registry must include the new client');
    assert.ok(stats.some((s) => s.purpose === 'denylist'), 'denylist purpose must be present');

    // Drain — must complete without throwing even though the socket never connected.
    await closeAllRedisClients();
    const after = getRedisClientStats();
    assert.equal(after.length, 0, 'registry must be empty after drain');
  } finally {
    if (orig === undefined) delete process.env.REDIS_HOST;
    else process.env.REDIS_HOST = orig;
    delete process.env.REDIS_PORT;
  }
});

test('closeAllRedisClients is idempotent (safe to call twice)', async () => {
  await closeAllRedisClients();
  await closeAllRedisClients(); // must not throw
  assert.equal(getRedisClientStats().length, 0);
});
