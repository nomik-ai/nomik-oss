#!/usr/bin/env tsx
// The PURE boundary validator + evaluator + pause-and-ask gate policy (no PG, no real clock — the clock
// is injected). Locks the budget/deadline state matrix, that `breached` is the pause-and-ask signal, and
// that a breach can only TIGHTEN the gate (never relax it). Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:goal-boundary

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBoundary, evaluateBoundary, escalateGateOnBreach, isBudgetExhausted } from '../src/modules/goals/domain/boundary';
import type { GoalBoundary } from '../src/modules/goals/domain/types';

const NOW = '2026-06-11T12:00:00.000Z';
const b = (over: Partial<GoalBoundary> = {}): GoalBoundary => ({ budgetUsdCents: null, softPct: null, deadline: null, autonomy: null, ...over });

test('validateBoundary: an empty boundary is valid + inert (all null)', () => {
  const v = validateBoundary({});
  assert.ok(v.ok);
  if (v.ok) assert.deepEqual(v.boundary, { budgetUsdCents: null, softPct: null, deadline: null, autonomy: null });
});

test('validateBoundary: budget/softPct/deadline/autonomy accepted when well-formed', () => {
  const v = validateBoundary({ budgetUsdCents: 5000, softPct: 75, deadline: '2026-06-20T00:00:00Z', autonomy: { money: 'approval', destructive: 'approval' } });
  assert.ok(v.ok);
  if (v.ok) {
    assert.equal(v.boundary.budgetUsdCents, 5000);
    assert.equal(v.boundary.softPct, 75);
    assert.deepEqual(v.boundary.autonomy, { money: 'approval', destructive: 'approval' });
  }
});

test('validateBoundary: rejects malformed fields', () => {
  assert.equal(validateBoundary(null).ok, false);
  assert.equal(validateBoundary([]).ok, false);
  assert.equal(validateBoundary({ budgetUsdCents: -1 }).ok, false);
  assert.equal(validateBoundary({ budgetUsdCents: 50.5 }).ok, false);
  assert.equal(validateBoundary({ softPct: 0 }).ok, false);
  assert.equal(validateBoundary({ softPct: 100 }).ok, false);
  assert.equal(validateBoundary({ deadline: 'not-a-date' }).ok, false);
  assert.equal(validateBoundary({ autonomy: { money: 'bogus' } }).ok, false);
  assert.equal(validateBoundary({ autonomy: { bogus: 'approval' } }).ok, false);
  assert.equal(validateBoundary({ autonomy: 'x' }).ok, false);
});

test('evaluateBoundary budget: ok < soft(80%) < breach(>=limit)', () => {
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 0, NOW).budget!.state, 'ok');
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 3999, NOW).budget!.state, 'ok');   // 79%
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 4000, NOW).budget!.state, 'soft');  // 80%
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 4999, NOW).budget!.state, 'soft');
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 5000, NOW).budget!.state, 'breach');
  const over = evaluateBoundary(b({ budgetUsdCents: 5000 }), 6000, NOW).budget!;
  assert.equal(over.state, 'breach');
  assert.equal(over.remainingUsdCents, -1000);
  assert.equal(over.pct, 120);
});

test('evaluateBoundary budget: custom softPct shifts the soft threshold', () => {
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000, softPct: 50 }), 2600, NOW).budget!.state, 'soft'); // 52%
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000, softPct: 50 }), 2400, NOW).budget!.state, 'ok');   // 48%
});

test('evaluateBoundary deadline: ok > due_soon(<=24h) > overdue(past)', () => {
  assert.equal(evaluateBoundary(b({ deadline: '2026-06-13T12:00:00Z' }), 0, NOW).deadline!.state, 'ok');       // +48h
  assert.equal(evaluateBoundary(b({ deadline: '2026-06-12T00:00:00Z' }), 0, NOW).deadline!.state, 'due_soon'); // +12h
  assert.equal(evaluateBoundary(b({ deadline: '2026-06-11T06:00:00Z' }), 0, NOW).deadline!.state, 'overdue');  // -6h
});

test('evaluateBoundary: breached = budget breach OR overdue (the pause-and-ask signal)', () => {
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000 }), 6000, NOW).breached, true);                  // over budget
  assert.equal(evaluateBoundary(b({ deadline: '2026-06-10T00:00:00Z' }), 0, NOW).breached, true);         // overdue
  assert.equal(evaluateBoundary(b({ budgetUsdCents: 5000, deadline: '2026-07-01T00:00:00Z' }), 100, NOW).breached, false); // in bounds
  assert.equal(evaluateBoundary(b(), 9999, NOW).breached, false);                                          // unbounded → never breached
});

test('evaluateBoundary: an unbounded goal yields null axes', () => {
  const s = evaluateBoundary(b(), 1234, NOW);
  assert.equal(s.budget, null);
  assert.equal(s.deadline, null);
  assert.equal(s.breached, false);
});

test('escalateGateOnBreach: a breach tightens free/review → approval; never relaxes', () => {
  assert.equal(escalateGateOnBreach('free', true), 'approval');
  assert.equal(escalateGateOnBreach('review', true), 'approval');
  assert.equal(escalateGateOnBreach('approval', true), 'approval');
  assert.equal(escalateGateOnBreach('free', false), 'free');    // in bounds → untouched
  assert.equal(escalateGateOnBreach('review', false), 'review');
});

test('isBudgetExhausted: only a BUDGET breach is the hard wall — soft/ok/overdue are not (CONDUCTOR-LOOP §G4)', () => {
  assert.equal(isBudgetExhausted(evaluateBoundary(b({ budgetUsdCents: 5000 }), 5000, NOW)), true);  // ceiling crossed
  assert.equal(isBudgetExhausted(evaluateBoundary(b({ budgetUsdCents: 5000 }), 6000, NOW)), true);  // over
  assert.equal(isBudgetExhausted(evaluateBoundary(b({ budgetUsdCents: 5000 }), 4000, NOW)), false); // soft (80%) — not a wall
  assert.equal(isBudgetExhausted(evaluateBoundary(b({ budgetUsdCents: 5000 }), 100, NOW)), false);  // ok
  assert.equal(isBudgetExhausted(evaluateBoundary(b({ deadline: '2020-01-01T00:00:00.000Z' }), 0, NOW)), false); // overdue, no budget → soft, not wall
  assert.equal(isBudgetExhausted(evaluateBoundary(b(), 9999, NOW)), false); // unbounded
});
