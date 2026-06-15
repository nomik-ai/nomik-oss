#!/usr/bin/env tsx
// Layer A — reactive last-resort recovery (D-HEAL-16). Bounded prune→fresh that guarantees a thread
// never stays permanently bricked by a malformed-request 400 the guard didn't pre-empt.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pruneForRecovery, MAX_MALFORMED_RECOVERIES } from '../src/resilience/recover';

const isUser = (m: { role: string }) => m.role === 'user';

test('attempt 0 prunes to a recent window starting at a user turn', () => {
  const h = [{ role: 'user', n: 1 }, { role: 'assistant' }, { role: 'user', n: 2 }, { role: 'assistant' }, { role: 'user', n: 3 }, { role: 'assistant' }];
  const p = pruneForRecovery(h, 0, isUser);
  assert.ok(p.length < h.length, 'pruned');
  assert.equal(p[0].role, 'user', 'starts at a user turn');
});

test('attempt 1 keeps ONLY the trailing run from the LAST user turn (guaranteed-valid fresh state)', () => {
  const h = [{ role: 'user', n: 1 }, { role: 'assistant' }, { role: 'user', n: 2 }, { role: 'assistant' }];
  const p = pruneForRecovery(h, 1, isUser);
  assert.equal(p[0].role, 'user');
  assert.equal((p[0] as unknown as { n: number }).n, 2, 'from the last user turn, not the first');
});

test('a single-message history is returned as-is (nothing to prune)', () => {
  const h = [{ role: 'user', n: 1 }];
  // pruneForRecovery returns a fresh array even on the nothing-to-prune path
  // (recover.ts:24 returns messages.slice() so engine truncate-in-place can't
  // empty the caller's array) — assert value-equality, not reference-equality.
  assert.deepEqual(pruneForRecovery(h, 0, isUser), h);
  assert.deepEqual(pruneForRecovery(h, 1, isUser), h);
});

test('recovery is bounded (the engines cap at MAX_MALFORMED_RECOVERIES)', () => {
  assert.equal(MAX_MALFORMED_RECOVERIES, 2);
});
