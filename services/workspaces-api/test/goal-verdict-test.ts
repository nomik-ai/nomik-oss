#!/usr/bin/env tsx
// next-UX P3 (M3) — the PURE 2-D verdict grader. No PG, no clock. Locks the completion grading matrix
// and that gradeVerdict assembles the record with achievement passed THROUGH (platform-read — the
// grader never invents it). Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-verdict

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCompletion, gradeVerdict } from '../src/modules/goals/domain/verdict';

test('completion: abandoned is always missed, regardless of board progress', () => {
  assert.equal(computeCompletion('abandoned', { done: 5, total: 5 }), 'missed');
  assert.equal(computeCompletion('abandoned', { done: 0, total: 0 }), 'missed');
});

test('completion: done with all (or no tracked) tasks → success', () => {
  assert.equal(computeCompletion('done', { done: 0, total: 0 }), 'success'); // no board evidence → trust the close call
  assert.equal(computeCompletion('done', { done: 4, total: 4 }), 'success');
  assert.equal(computeCompletion('done', { done: 5, total: 4 }), 'success'); // defensive: done ≥ total
});

test('completion: done with tasks still open → partial (blameless)', () => {
  assert.equal(computeCompletion('done', { done: 1, total: 4 }), 'partial');
  assert.equal(computeCompletion('done', { done: 0, total: 4 }), 'partial');
});

test('gradeVerdict assembles the 2-D record; achievement is carried through unchanged', () => {
  const v = gradeVerdict({ outcome: 'done', shipped: { done: 3, total: 4 }, achievement: 'unmeasured', note: 'ran out of runway' });
  assert.deepEqual(v, {
    completion: 'partial',
    achievement: 'unmeasured',
    shipped: { done: 3, total: 4 },
    metric: null,
    note: 'ran out of runway',
  });
});

test('gradeVerdict: a bound metric + hit is carried; a missing note defaults to null', () => {
  const v = gradeVerdict({ outcome: 'done', shipped: { done: 2, total: 2 }, achievement: 'hit', metric: { key: 'p95', label: 'p95 latency', value: -58 } });
  assert.equal(v.completion, 'success');
  assert.equal(v.achievement, 'hit');
  assert.deepEqual(v.metric, { key: 'p95', label: 'p95 latency', value: -58 });
  assert.equal(v.note, null);
});

test('the blameless quadrant exists: success completion can pair with a miss achievement', () => {
  const v = gradeVerdict({ outcome: 'done', shipped: { done: 3, total: 3 }, achievement: 'miss' });
  assert.equal(v.completion, 'success');
  assert.equal(v.achievement, 'miss'); // "shipped but no movement" — orthogonal axes
});
