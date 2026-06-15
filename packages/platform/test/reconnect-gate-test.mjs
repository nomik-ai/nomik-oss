#!/usr/bin/env node
// Contract tests for the NATS ReconnectGate semaphore.
//
// Verifies the storm-protection claim made in Phase 1:
//   • gate enforces NATS_POOL_REOPEN_CONCURRENCY ceiling
//   • release is idempotent (double-release does not corrupt state)
//   • stats reflect in-flight + waiting accurately
//   • waiters resume in FIFO order on release
//
//   pnpm --filter @nomik/platform run test:reconnect-gate

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { acquireNatsConnectSlot, natsConnectGateStats } from '@nomik/platform';

test('gate caps concurrent connect() at NATS_POOL_REOPEN_CONCURRENCY', async () => {
  const { max } = natsConnectGateStats();
  assert.ok(max >= 1, 'gate must have a max ≥ 1');

  // Acquire `max` slots and verify the gate reports `inFlight === max`.
  const tokens = [];
  for (let i = 0; i < max; i++) tokens.push(await acquireNatsConnectSlot());
  assert.equal(natsConnectGateStats().inFlight, max, 'all max slots must be in-flight');
  assert.equal(natsConnectGateStats().waiting, 0, 'no waiters yet — no over-acquire');

  // One more acquire blocks. Race it against a timeout to prove it doesn't
  // resolve until a slot is released.
  let oneMoreReleased = false;
  const oneMore = acquireNatsConnectSlot().then((release) => {
    oneMoreReleased = true;
    return release;
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(oneMoreReleased, false, 'extra acquire must block while gate is full');
  assert.equal(natsConnectGateStats().waiting, 1, 'gate must report 1 waiter');

  // Release one — the waiter resumes.
  tokens.pop()();
  const extraRelease = await oneMore;
  assert.equal(oneMoreReleased, true, 'waiter must resume on release');
  assert.equal(natsConnectGateStats().inFlight, max, 'in-flight stays at max (one out, one in)');
  assert.equal(natsConnectGateStats().waiting, 0, 'waiter consumed');

  // Cleanup
  extraRelease();
  for (const release of tokens) release();
  assert.equal(natsConnectGateStats().inFlight, 0, 'all slots released');
});

test('release is idempotent (double-release does not corrupt state)', async () => {
  const release = await acquireNatsConnectSlot();
  assert.equal(natsConnectGateStats().inFlight, 1);
  release();
  release(); // second call must be a no-op
  assert.equal(natsConnectGateStats().inFlight, 0, 'double-release must not decrement past 0');
});

test('FIFO ordering: waiters resume in order', async () => {
  const { max } = natsConnectGateStats();
  // Fill the gate first.
  const heldTokens = [];
  for (let i = 0; i < max; i++) heldTokens.push(await acquireNatsConnectSlot());

  // Queue 3 waiters in order.
  const order = [];
  const w1 = acquireNatsConnectSlot().then((r) => { order.push(1); return r; });
  const w2 = acquireNatsConnectSlot().then((r) => { order.push(2); return r; });
  const w3 = acquireNatsConnectSlot().then((r) => { order.push(3); return r; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(natsConnectGateStats().waiting, 3, 'three waiters queued');

  // Release in order — each release wakes the next waiter.
  heldTokens.pop()();
  const r1 = await w1;
  heldTokens.pop()();
  const r2 = await w2;
  heldTokens.pop()();
  const r3 = await w3;
  assert.deepEqual(order, [1, 2, 3], 'waiters must resume in FIFO order');

  // Cleanup
  r1(); r2(); r3();
  for (const release of heldTokens) release();
});
