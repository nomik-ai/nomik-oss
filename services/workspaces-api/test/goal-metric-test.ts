#!/usr/bin/env tsx
// The PURE achievement evaluator + metric validator (no PG, no clock). Locks the hit/miss matrix per
// comparator, that a null reading is honestly 'unmeasured', and that validateMetric accepts a well-
// formed metric + rejects every malformed field. Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:goal-metric

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAchievement, validateMetric, METRIC_SOURCES, METRIC_COMPARATORS, isInternalSource } from '../src/modules/goals/domain/metric';
import type { GoalMetric } from '../src/modules/goals/domain/types';

const m = (over: Partial<GoalMetric> = {}): GoalMetric => ({
  key: 'backlog', label: 'Open support tickets', target: 50, comparator: '<=', source: 'manual', unit: 'count', baseline: 120, ...over,
});

test('evaluateAchievement: <= hits at/under target, misses above', () => {
  assert.equal(evaluateAchievement(m({ comparator: '<=', target: 50 }), 38), 'hit');
  assert.equal(evaluateAchievement(m({ comparator: '<=', target: 50 }), 50), 'hit'); // boundary inclusive
  assert.equal(evaluateAchievement(m({ comparator: '<=', target: 50 }), 51), 'miss');
});

test('evaluateAchievement: >= hits at/over target, misses below', () => {
  assert.equal(evaluateAchievement(m({ comparator: '>=', target: 1000 }), 1200), 'hit');
  assert.equal(evaluateAchievement(m({ comparator: '>=', target: 1000 }), 1000), 'hit');
  assert.equal(evaluateAchievement(m({ comparator: '>=', target: 1000 }), 999), 'miss');
});

test('evaluateAchievement: == is exact', () => {
  assert.equal(evaluateAchievement(m({ comparator: '==', target: 0 }), 0), 'hit');
  assert.equal(evaluateAchievement(m({ comparator: '==', target: 0 }), 1), 'miss');
});

test('evaluateAchievement: a null / non-finite reading is unmeasured (honest, blameless)', () => {
  assert.equal(evaluateAchievement(m(), null), 'unmeasured');
  assert.equal(evaluateAchievement(m(), Number.NaN), 'unmeasured');
  assert.equal(evaluateAchievement(m(), Infinity), 'unmeasured');
});

test('the baseline never affects the hit test — only the reading vs target does', () => {
  // baseline 120 → reading 60 is still a MISS for target<=50, even though it "moved" from baseline.
  assert.equal(evaluateAchievement(m({ baseline: 120, target: 50, comparator: '<=' }), 60), 'miss');
});

test('validateMetric: a well-formed metric is accepted + trimmed', () => {
  const v = validateMetric({ key: '  signups ', label: ' New signups ', target: 500, comparator: '>=', source: 'manual', unit: 'count', baseline: 0 });
  assert.ok(v.ok);
  if (v.ok) {
    assert.equal(v.metric.key, 'signups');
    assert.equal(v.metric.label, 'New signups');
    assert.equal(v.metric.target, 500);
    assert.equal(v.metric.comparator, '>=');
    assert.equal(v.metric.source, 'manual');
  }
});

test('validateMetric: unit/baseline default to null when omitted', () => {
  const v = validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'tasks_done' });
  assert.ok(v.ok);
  if (v.ok) { assert.equal(v.metric.unit, null); assert.equal(v.metric.baseline, null); }
});

test('validateMetric: rejects each malformed field with a clear message', () => {
  assert.equal(validateMetric(null).ok, false);
  assert.equal(validateMetric([]).ok, false);
  assert.equal(validateMetric({ key: '', label: 'l', target: 1, comparator: '==', source: 'manual' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: '', target: 1, comparator: '==', source: 'manual' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 'x', comparator: '==', source: 'manual' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: Number.NaN, comparator: '==', source: 'manual' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 1, comparator: '!=', source: 'manual' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'nope' }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'manual', unit: 123 }).ok, false);
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'manual', baseline: 'x' }).ok, false);
});

test('the source/comparator enums are the documented sets; internal vs recorded split is correct', () => {
  assert.deepEqual([...METRIC_COMPARATORS], ['>=', '<=', '==']);
  assert.deepEqual([...METRIC_SOURCES], ['tasks_done', 'tasks_total', 'cost_usd_cents', 'workflow_runs', 'approvals', 'learnings', 'manual', 'connector']);
  assert.equal(isInternalSource('cost_usd_cents'), true);
  assert.equal(isInternalSource('tasks_done'), true);
  assert.equal(isInternalSource('manual'), false);
  assert.equal(isInternalSource('connector'), false); // recorded source — reads off the latest reading
});

test("validateMetric: connectorId is required for source 'connector' and rejected for others", () => {
  // connector source needs a bound connection id
  assert.equal(validateMetric({ key: 'mrr', label: 'MRR', target: 1000, comparator: '>=', source: 'connector' }).ok, false);
  const ok = validateMetric({ key: 'mrr', label: 'MRR', target: 1000, comparator: '>=', source: 'connector', connectorId: ' bind_abc ', unit: '$' });
  assert.ok(ok.ok);
  if (ok.ok) { assert.equal(ok.metric.source, 'connector'); assert.equal(ok.metric.connectorId, 'bind_abc'); }
  // connectorId on a non-connector source is rejected (provenance only belongs to 'connector')
  assert.equal(validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'manual', connectorId: 'bind_abc' }).ok, false);
  // a non-connector source defaults connectorId to null
  const internal = validateMetric({ key: 'k', label: 'l', target: 1, comparator: '==', source: 'tasks_done' });
  assert.ok(internal.ok);
  if (internal.ok) assert.equal(internal.metric.connectorId, null);
});
