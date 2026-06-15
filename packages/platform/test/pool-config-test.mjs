#!/usr/bin/env node
// Contract tests for the env-driven connection-pool config loader.
//
// Proves: documented defaults, env override, and FAIL-FAST validation (a bad
// value throws at boot with the offending var named — never a silent mis-tune).
// See docs/specs/CONNECTION-POOLING.md.
//
//   pnpm --filter @nomik/platform run test:pool-config

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { loadPoolConfig } from '@nomik/platform';

test('defaults: empty env yields the documented SOTA defaults', () => {
  const c = loadPoolConfig({});
  assert.equal(c.pg.max, 20);
  assert.equal(c.pg.min, 2);
  assert.equal(c.pg.idleTimeoutMillis, 30000);
  assert.equal(c.pg.connectionTimeoutMillis, 10000);
  assert.equal(c.pg.maxUses, 7500);
  assert.equal(c.pg.keepAlive, true);
  assert.equal(c.pg.applicationName, 'agentworkspace');
  // Breaking-risk timeouts default OFF (0) — opt-in per the migration carve-out.
  assert.equal(c.pg.statementTimeoutMs, 0);
  assert.equal(c.pg.queryTimeoutMs, 0);
  assert.equal(c.pg.idleInTransactionTimeoutMs, 0);
  // Redis
  assert.equal(c.redis.maxRetriesPerRequest, 3);
  assert.equal(c.redis.commandTimeoutMs, 5000);
  assert.equal(c.redis.connectTimeoutMs, 10000);
  // NATS
  assert.equal(c.nats.maxReconnectAttempts, -1);
  assert.equal(c.nats.pingIntervalMs, 20000);
  assert.equal(c.nats.maxPingOut, 3);
  assert.equal(c.nats.poolMax, 1000);
  assert.equal(c.nats.poolIdleTtlMs, 1800000);
});

test('env override: values are coerced + applied', () => {
  const c = loadPoolConfig({
    PG_POOL_MAX: '50',
    PG_STATEMENT_TIMEOUT_MS: '10000',
    PG_KEEPALIVE: 'false',
    REDIS_COMMAND_TIMEOUT_MS: '0',
    NATS_PING_INTERVAL_MS: '30000',
  });
  assert.equal(c.pg.max, 50);
  assert.equal(c.pg.statementTimeoutMs, 10000);
  assert.equal(c.pg.keepAlive, false);
  assert.equal(c.redis.commandTimeoutMs, 0); // 0 = explicitly disabled
  assert.equal(c.nats.pingIntervalMs, 30000);
});

test('fail-fast: non-numeric value throws with the var named', () => {
  assert.throws(
    () => loadPoolConfig({ PG_POOL_MAX: 'abc' }),
    /PG_POOL_MAX/,
  );
});

test('fail-fast: out-of-bounds value throws (PG_POOL_MAX max is 500)', () => {
  assert.throws(
    () => loadPoolConfig({ PG_POOL_MAX: '99999' }),
    /PG_POOL_MAX/,
  );
});

test('fail-fast: negative pool size rejected', () => {
  assert.throws(() => loadPoolConfig({ PG_POOL_MIN: '-5' }), /PG_POOL_MIN/);
});

test('NATS infinite reconnect (-1) is accepted', () => {
  const c = loadPoolConfig({ NATS_MAX_RECONNECT_ATTEMPTS: '-1' });
  assert.equal(c.nats.maxReconnectAttempts, -1);
});
