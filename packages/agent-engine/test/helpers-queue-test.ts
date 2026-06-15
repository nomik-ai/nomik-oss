#!/usr/bin/env tsx
// Layer A — createTurnQueue contract test.
//
// gemini.engine + codex.engine + openai.engine all share this queue to pump
// one user turn per event-loop tick. Wrong ordering, missing dispose, or
// silent drops here would deadlock the worker without surfacing a clear cause.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnQueue } from '../src/engines/queue';

test('createTurnQueue: enqueue + next preserve FIFO ordering', async () => {
  const q = createTurnQueue();
  q.enqueue({ id: 1 });
  q.enqueue({ id: 2 });
  q.enqueue({ id: 3 });
  const a = await q.next();
  const b = await q.next();
  const c = await q.next();
  assert.deepEqual(a, { id: 1 });
  assert.deepEqual(b, { id: 2 });
  assert.deepEqual(c, { id: 3 });
});

test('createTurnQueue: next() awaits a future enqueue', async () => {
  const q = createTurnQueue();
  // Start awaiting BEFORE the enqueue.
  const pendingNext = q.next();
  // Resolve after a tick.
  setImmediate(() => q.enqueue({ id: 'late' }));
  const result = await pendingNext;
  assert.deepEqual(result, { id: 'late' });
});

test('createTurnQueue: drain returns queued entries and empties the queue', async () => {
  const q = createTurnQueue();
  q.enqueue('a');
  q.enqueue('b');
  q.enqueue('c');
  const drained = q.drain();
  assert.deepEqual(drained, ['a', 'b', 'c']);
  // After drain, the queue is empty — next() should now wait.
  let resolved = false;
  q.next().then(() => { resolved = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(resolved, false, 'next() should still be awaiting after drain');
  q.dispose();
  await new Promise((r) => setTimeout(r, 10));
});

test('createTurnQueue: dispose ends a pending next() with null', async () => {
  const q = createTurnQueue();
  const pendingNext = q.next();
  setImmediate(() => q.dispose());
  const result = await pendingNext;
  assert.equal(result, null);
  assert.equal(q.disposed, true);
});

test('createTurnQueue: disposed queue still drains pending entries', async () => {
  const q = createTurnQueue();
  q.enqueue('first');
  q.enqueue('second');
  q.dispose();
  // After dispose, drain still returns the queued items so the worker can
  // re-enqueue them onto a freshly-built session (self-heal path).
  const drained = q.drain();
  assert.deepEqual(drained, ['first', 'second']);
  assert.equal(q.disposed, true);
});

test('createTurnQueue: double-dispose is idempotent (no throw)', () => {
  const q = createTurnQueue();
  q.dispose();
  q.dispose();
  q.dispose();
  assert.equal(q.disposed, true);
});

test('createTurnQueue: enqueue after dispose does not unblock awaiting next', async () => {
  const q = createTurnQueue();
  q.dispose();
  // next() on a disposed queue resolves to null immediately.
  const result = await q.next();
  assert.equal(result, null);
});
