#!/usr/bin/env tsx
// Layer A — MCP connection robustness: connectWithRetry (timeout + retry-with-backoff + onFail
// eviction). Pure control-flow, DI'd — no MCP subprocess spawn needed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectWithRetry } from '@nomik/agent-engine';

test('connectWithRetry: succeeds on first try → returns the value, no onFail', async () => {
  let fails = 0;
  const out = await connectWithRetry(async () => 'ok', () => { fails++; }, { timeoutMs: 500, retries: 2 });
  assert.equal(out, 'ok');
  assert.equal(fails, 0);
});

test('connectWithRetry: retries after transient failures, then succeeds', async () => {
  let attempts = 0;
  let evicts = 0;
  const out = await connectWithRetry(
    async () => { attempts++; if (attempts < 3) throw new Error(`cold ${attempts}`); return 'late-ok'; },
    () => { evicts++; },
    { timeoutMs: 500, retries: 2 },
  );
  assert.equal(out, 'late-ok');
  assert.equal(attempts, 3, '2 failures + 1 success');
  assert.equal(evicts, 2, 'onFail runs after each of the 2 failures');
});

test('connectWithRetry: throws the last error after exhausting retries', async () => {
  let attempts = 0;
  await assert.rejects(
    () => connectWithRetry(
      async () => { attempts++; throw new Error('NATS unreachable'); },
      () => {},
      { timeoutMs: 300, retries: 2 },
    ),
    /NATS unreachable/,
  );
  assert.equal(attempts, 3, 'first try + 2 retries');
});

test('connectWithRetry: a hanging connect is bounded by timeout (never hangs)', async () => {
  const t0 = Date.now();
  await assert.rejects(
    () => connectWithRetry(
      () => new Promise<string>(() => { /* never resolves */ }),
      () => {},
      { timeoutMs: 120, retries: 1 },
    ),
    /timed out after 120ms/,
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `expected bounded time, took ${elapsed}ms`);
});

test('connectWithRetry: defaults are retries=2 (3 total attempts)', async () => {
  let attempts = 0;
  await assert.rejects(
    () => connectWithRetry(async () => { attempts++; throw new Error('x'); }, () => {}, { timeoutMs: 50 }),
  );
  assert.equal(attempts, 3);
});

test('connectWithRetry: onFail fires before each backoff, not after success', async () => {
  const order: string[] = [];
  await connectWithRetry(
    async () => { order.push('try'); if (order.filter((x) => x === 'try').length < 2) throw new Error('e'); return 1; },
    () => order.push('evict'),
    { timeoutMs: 200, retries: 3 },
  );
  // try (fail) → evict → try (success). No trailing evict.
  assert.deepEqual(order, ['try', 'evict', 'try']);
});
