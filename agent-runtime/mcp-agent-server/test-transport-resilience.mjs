#!/usr/bin/env node
// Transport-resilience contract test — pins the ConnectScheduler retry/backoff math, the
// state-transition fanout, and the human-facing tool-gate refusal message.
//
// Lives at the package root (alongside test-widgets.mjs / test-connectors-registry.mjs) so
// it runs under the same `mcp-agent-server-tools` CI gate — no NATS, no DB, no env required.
//
// The bug this guards against: the original boot path made ONE NATS connect attempt and gave up
// silently on any throw, leaving `this.nc` null for the rest of the agent's life. Every squad
// tool then short-circuited with a content-only "Transport unavailable; retry shortly." string
// — `isError:false`, so the audit hook recorded the failure as a success. Oracle's chat reply
// rendered as a "thought · 2 tools" bubble (no actual channel message was published) and the
// operator had no way to tell that transport was the cause. The scheduler keeps retrying until
// it connects or is cancelled; the gate now returns a structured isError:true envelope; every
// state change fans out as an MCP notifications/message.
//
// Run: node --test test-transport-resilience.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  ConnectScheduler,
  backoffMs,
  transportUnavailableMessage,
} = require('./connect-scheduler.js');

// ── backoffMs (pure) ───────────────────────────────────────────────────────

test('backoffMs: bounded by full-jitter window of min(cap, base * 2^(attempt-1))', () => {
  // Window math (base 1000ms, cap 30000ms): rnd × min(cap, base × 2^(n-1)), then floor.
  assert.equal(backoffMs(1, () => 0), 0, 'attempt 1, jitter 0 → 0ms');
  assert.equal(backoffMs(1, () => 0.5), 500, 'attempt 1, jitter 0.5 → 500ms');
  assert.equal(backoffMs(2, () => 0.5), 1000, 'attempt 2 window 2000, jitter 0.5 → 1000ms');
  assert.equal(backoffMs(3, () => 0.5), 2000, 'attempt 3 window 4000, jitter 0.5 → 2000ms');
  // Cap kicks in around attempt 6 (2^5 = 32 > 30 cap). attempt 20 stays clamped at the 30s cap window.
  assert.equal(backoffMs(20, () => 0.5), 15000, 'attempt 20, jitter 0.5 → cap × 0.5 = 15000ms');
});

test('backoffMs: random() = 0.5 yields half the window (no off-by-one)', () => {
  assert.equal(backoffMs(1, () => 0.5), 500);
  assert.equal(backoffMs(4, () => 0.5), 4000); // 8000 * 0.5
});

test('backoffMs: attempt <= 0 floors to base window (defensive — caller passes 1-based)', () => {
  // Math.max(0, attempt-1) keeps the exponent non-negative for attempt 0 / negative inputs.
  assert.equal(backoffMs(0, () => 0.5), 500);
  assert.equal(backoffMs(-5, () => 0.5), 500);
});

// ── ConnectScheduler.runUntilConnected ─────────────────────────────────────

function makeStubHooks() {
  const states = [];
  const sleeps = [];
  let nowMs = 1_000_000;
  return {
    states,
    sleeps,
    advance: (ms) => { nowMs += ms; },
    hooks: {
      onState: (s) => states.push({ ...s }),
      sleep: async (ms) => { sleeps.push(ms); nowMs += ms; },
      now: () => nowMs,
      random: () => 0.5, // deterministic full-jitter midpoint
    },
  };
}

test('runUntilConnected: returns the value on first success, emits two transitions', async () => {
  const t = makeStubHooks();
  const sched = new ConnectScheduler(t.hooks);
  const value = await sched.runUntilConnected(async () => ({ ok: true }));
  assert.deepEqual(value, { ok: true });
  assert.equal(t.states.length, 2, 'pending → connected (two transitions)');
  assert.equal(t.states[0].status, 'pending');
  assert.equal(t.states[0].attempt, 1);
  assert.equal(t.states[1].status, 'connected');
  assert.equal(t.states[1].attempt, 1);
  assert.equal(t.states[1].lastError, null);
  assert.equal(t.sleeps.length, 0, 'no backoff on first-try success');
});

test('runUntilConnected: retries on throw, surfaces lastError + nextRetryAt, eventually connects', async () => {
  const t = makeStubHooks();
  const sched = new ConnectScheduler(t.hooks);
  let calls = 0;
  const value = await sched.runUntilConnected(async () => {
    calls++;
    if (calls < 3) throw new Error('maximum account active connections exceeded');
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 3, 'three connect attempts');
  // States: pending(1) → pending(1,err) → pending(2) → pending(2,err) → pending(3) → connected(3)
  assert.equal(t.states.length, 6);
  // First fail recorded with lastError + nextRetryAt set.
  const firstFail = t.states[1];
  assert.equal(firstFail.status, 'pending');
  assert.equal(firstFail.lastError, 'maximum account active connections exceeded');
  assert.ok(firstFail.nextRetryAt !== null && firstFail.nextRetryAt > 0, 'nextRetryAt set on fail');
  // Final transition is 'connected'.
  assert.equal(t.states[t.states.length - 1].status, 'connected');
  assert.equal(t.states[t.states.length - 1].lastError, null);
  // Backoffs: attempt 1 → 500ms, attempt 2 → 1000ms (random=0.5, base 1000ms exp).
  assert.deepEqual(t.sleeps, [500, 1000]);
});

test('runUntilConnected: stringifies non-Error throws (e.g. broker-rejected string)', async () => {
  const t = makeStubHooks();
  const sched = new ConnectScheduler(t.hooks);
  let calls = 0;
  await sched.runUntilConnected(async () => {
    calls++;
    if (calls === 1) throw 'NATS_ERR_REJECT'; // eslint-disable-line no-throw-literal -- reason: library throws plain strings on some auth paths
    return 'ok';
  });
  assert.equal(t.states[1].lastError, 'NATS_ERR_REJECT');
});

test('runUntilConnected: returns undefined when cancelled mid-loop, no further transitions', async () => {
  const t = makeStubHooks();
  const sched = new ConnectScheduler(t.hooks);
  let calls = 0;
  const value = await sched.runUntilConnected(async () => {
    calls++;
    if (calls === 1) { sched.cancel(); throw new Error('boom'); }
    return 'ok';
  });
  assert.equal(value, undefined);
  // After cancel(), the loop exits without firing another pending/connected transition.
  // States: pending(1) → no second transition (cancelled before recording the fail).
  assert.equal(calls, 1);
  assert.equal(t.states.filter((s) => s.status === 'connected').length, 0);
});

test('runUntilConnected: onState exception does not wedge the scheduler', async () => {
  const states = [];
  let throws = 2;
  const sched = new ConnectScheduler({
    onState: (s) => { states.push(s); if (throws-- > 0) throw new Error('hook boom'); },
    sleep: async () => {},
    now: () => 0,
    random: () => 0,
  });
  const value = await sched.runUntilConnected(async () => 'ok');
  assert.equal(value, 'ok'); // scheduler completed despite onState throws
  assert.equal(states.length, 2);
});

// ── markClosed ─────────────────────────────────────────────────────────────

test('markClosed: transitions to closed, preserves attempt counter + lastError', async () => {
  const t = makeStubHooks();
  const sched = new ConnectScheduler(t.hooks);
  await sched.runUntilConnected(async () => 'ok');
  sched.markClosed();
  const final = t.states[t.states.length - 1];
  assert.equal(final.status, 'closed');
  assert.equal(final.attempt, 1, 'attempt counter preserved across markClosed');
  assert.equal(final.nextRetryAt, null, 'closed means no retry pending');
});

// ── transportUnavailableMessage (gate string contract) ─────────────────────

test('transportUnavailableMessage: includes status, attempt, lastError, and retry ETA', () => {
  const msg = transportUnavailableMessage(
    { status: 'pending', attempt: 4, lastError: 'maximum account active connections exceeded', nextRetryAt: 5_000 },
    () => 1_000, // pretend "now" is 1000ms → 4000ms remaining → 4s
  );
  assert.match(msg, /Transport unavailable/);
  assert.match(msg, /status=pending/);
  assert.match(msg, /attempt=4/);
  assert.match(msg, /maximum account active connections exceeded/);
  assert.match(msg, /Retry in ~4s/);
});

test('transportUnavailableMessage: nextRetryAt=null (mid-attempt) renders 0s wait', () => {
  const msg = transportUnavailableMessage(
    { status: 'pending', attempt: 1, lastError: null, nextRetryAt: null },
    () => 0,
  );
  assert.match(msg, /Retry in ~0s/);
  // Null lastError surfaces as the readable placeholder, never "null".
  assert.match(msg, /connect in progress/);
  assert.doesNotMatch(msg, /null/);
});

test('transportUnavailableMessage: clamps negative wait (clock skew) to 0s', () => {
  const msg = transportUnavailableMessage(
    { status: 'pending', attempt: 2, lastError: 'oops', nextRetryAt: 100 },
    () => 9_999, // now is way past nextRetryAt
  );
  assert.match(msg, /Retry in ~0s/);
});

// ── Regression — the silent-failure shape MUST NOT come back ───────────────

test('regression: the prior silent "retry shortly" string is gone (forces operators to update if they reintroduce it)', () => {
  const msg = transportUnavailableMessage(
    { status: 'pending', attempt: 1, lastError: null, nextRetryAt: null },
    () => 0,
  );
  assert.doesNotMatch(msg, /retry shortly/i, 'the bare "retry shortly" wording was the silent-fail signature — keep it dead');
});
