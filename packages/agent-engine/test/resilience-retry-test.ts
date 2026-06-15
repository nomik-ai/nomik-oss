#!/usr/bin/env tsx
// Layer A — retry + circuit breaker (D-HEAL-7/8). Deterministic via injected sleep/rand/now.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  withRetry,
  CircuitBreaker,
  CircuitOpenError,
  fullJitter,
  RETRY_CAP_MS,
} from '../src/resilience/retry';

const noSleep = async () => {};
const transient = (status: number) => ({ message: `${status} transient`, status });
const terminal = () => ({ message: '401 unauthorized', status: 401 });

test('fullJitter stays within [0, min(cap, base·2^attempt))', () => {
  for (let a = 0; a < 10; a++) {
    const lo = fullJitter(a, 1000, RETRY_CAP_MS, () => 0);
    const hi = fullJitter(a, 1000, RETRY_CAP_MS, () => 0.9999);
    assert.equal(lo, 0);
    assert.ok(hi < Math.min(RETRY_CAP_MS, 1000 * 2 ** a) + 1);
    assert.ok(hi <= RETRY_CAP_MS);
  }
});

test('withRetry retries a transient failure then succeeds', async () => {
  let calls = 0;
  const r = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw transient(503);
    return 'ok';
  }, { sleep: noSleep, rand: () => 0, maxAttempts: 4 });
  assert.equal(r, 'ok');
  assert.equal(calls, 3);
});

test('withRetry does NOT retry a terminal failure', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => { calls += 1; throw terminal(); }, { sleep: noSleep, maxAttempts: 4 }),
  );
  assert.equal(calls, 1); // failed fast, no retries
});

test('withRetry throws after exhausting attempts on persistent transient failure', async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => { calls += 1; throw transient(429); }, { sleep: noSleep, rand: () => 0, maxAttempts: 3 }),
  );
  assert.equal(calls, 3);
});

test('CircuitBreaker opens after threshold, fast-fails, half-opens after cooldown, closes on success', () => {
  let t = 0;
  const br = new CircuitBreaker(3, 1000, () => t);
  assert.equal(br.canRequest(), true);
  br.recordFailure(); br.recordFailure(); br.recordFailure(); // 3 → open
  assert.equal(br.current, 'open');
  assert.equal(br.canRequest(), false); // within cooldown
  t = 1000; // cooldown elapsed
  assert.equal(br.canRequest(), true); // half_open probe allowed
  assert.equal(br.current, 'half_open');
  br.recordSuccess();
  assert.equal(br.current, 'closed');
});

test('CircuitBreaker: a failed half-open probe re-opens immediately', () => {
  let t = 0;
  const br = new CircuitBreaker(2, 1000, () => t);
  br.recordFailure(); br.recordFailure(); // open
  t = 1000; br.canRequest(); // → half_open
  br.recordFailure(); // probe fails
  assert.equal(br.current, 'open');
});

test('CircuitBreaker: overload trips the lower threshold faster', () => {
  const br = new CircuitBreaker(5, 1000, () => 0);
  br.recordFailure(true); br.recordFailure(true); br.recordFailure(true); // 3 overload → open (< 5)
  assert.equal(br.current, 'open');
});

test('withRetry fast-fails with CircuitOpenError when the breaker is already open', async () => {
  const br = new CircuitBreaker(1, 60_000, () => 0);
  br.recordFailure(); // open
  let calls = 0;
  await assert.rejects(
    withRetry(async () => { calls += 1; return 'x'; }, { breaker: br, sleep: noSleep }),
    (e: unknown) => e instanceof CircuitOpenError,
  );
  assert.equal(calls, 0); // never even called the provider
});
