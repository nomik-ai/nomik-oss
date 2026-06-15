#!/usr/bin/env tsx
// D-GOAL-8 pause-and-ask — the boundary→money-gate wiring. Two halves:
//   • PURE: escalateGateForGoalBreach (the dispatcher's escalation) tightens a would-be-allowed
//     consequential action to a hold on breach, and ONLY then (reads / unbreached / deny / hold untouched).
//   • PG: resolveGoalBoundarySignal (the caller's resolution) reads the goal's boundary + spend under the app
//     role (FORCE RLS) and reports the breach the dispatcher consumes. Run:
//     pnpm --filter @agentworkspace/workspaces-api run test:goal-boundary-gate

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import type { GateDecision } from '@nomik/platform';
import { escalateGateForGoalBreach, haltGateForBudgetExhausted } from '../src/modules/connectors/actionDispatcher';
import { resolveGoalBoundarySignal } from '../src/modules/goals/application/goalBoundaryGate';
import type { GoalBoundary } from '../src/modules/goals/domain/types';

// ── PURE: the escalation policy (no DB) ─────────────────────────────────────────────────────────────
const ALLOW: GateDecision = { effect: 'allow' };
const REVIEW: GateDecision = { effect: 'review', riskCategory: 'money' };
const HOLD: GateDecision = { effect: 'hold', riskCategory: 'money', gateLevel: 'approval' };
const DENY: GateDecision = { effect: 'deny', code: 'human-only', reason: 'agent attempted a human-only action' };

test('escalateGateForGoalBreach: a breach tightens a would-be-allowed consequential action to a hold', () => {
  assert.deepEqual(escalateGateForGoalBreach(ALLOW, true, 'money'), { effect: 'hold', riskCategory: 'money', gateLevel: 'approval' });
  assert.deepEqual(escalateGateForGoalBreach(REVIEW, true, 'money'), { effect: 'hold', riskCategory: 'money', gateLevel: 'approval' });
});

test('escalateGateForGoalBreach: a breach NEVER touches reads, unbreached goals, or already-gated decisions', () => {
  assert.deepEqual(escalateGateForGoalBreach(ALLOW, true, null), ALLOW);   // read (no risk class) — not consequential
  assert.deepEqual(escalateGateForGoalBreach(ALLOW, false, 'money'), ALLOW); // not breached → no escalation
  assert.deepEqual(escalateGateForGoalBreach(DENY, true, 'money'), DENY);   // human-only stays denied
  assert.deepEqual(escalateGateForGoalBreach(HOLD, true, 'money'), HOLD);   // already held — only ever tightens
});

// ── PURE: the HARD WALL (CONDUCTOR-LOOP §G4) — an exhausted budget DENIES, overriding a soft hold ──────
test('haltGateForBudgetExhausted: an exhausted budget DENIES a consequential agent action (overrides hold)', () => {
  const out = haltGateForBudgetExhausted(ALLOW, true, 'money', 'agent');
  assert.equal(out.effect, 'deny');
  if (out.effect === 'deny') assert.equal(out.code, 'goal_budget_exhausted');
  assert.equal(haltGateForBudgetExhausted(HOLD, true, 'money', 'agent').effect, 'deny'); // the wall overrides a soft hold
});

test('haltGateForBudgetExhausted: the wall never touches reads, humans, not-exhausted, or already-denied', () => {
  assert.deepEqual(haltGateForBudgetExhausted(ALLOW, true, null, 'agent'), ALLOW);     // read — no risk class
  assert.deepEqual(haltGateForBudgetExhausted(ALLOW, true, 'money', 'human'), ALLOW);  // human self-authorizes
  assert.deepEqual(haltGateForBudgetExhausted(ALLOW, false, 'money', 'agent'), ALLOW); // not exhausted
  assert.deepEqual(haltGateForBudgetExhausted(DENY, true, 'money', 'agent'), DENY);    // already denied — unchanged
});

// ── PG: the caller's breach resolution (real boundary + spend under FORCE RLS) ──────────────────────
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdGoals: string[] = [];
const ceIds: string[] = [];
let wsA = '';
let db: any, repo: any;
const NOW = '2026-06-11T00:00:00.000Z';

const boundary = (over: Partial<GoalBoundary>): GoalBoundary => ({ budgetUsdCents: null, softPct: null, deadline: null, autonomy: null, ...over });

async function makeGoal(title: string, b: GoalBoundary | undefined): Promise<string> {
  let id = '';
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const g = await repo.create({ title, detail: null, parentGoalId: null, charter: {}, boundary: b, createdByPrincipalId: null });
    id = g.id;
  });
  createdGoals.push(id);
  return id;
}

async function seedCost(goalId: string, usd: number): Promise<void> {
  const ev = crypto.randomUUID();
  ceIds.push(ev);
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  await su.query(
    `INSERT INTO workspace.cost_event (event_id, workspace_id, agent_id, engine, model, mode, cost_usd, goal_id)
     VALUES ($1, $2, $3, 'claude', 'x', 'local', $4, $5)`,
    [ev, wsA, crypto.randomUUID(), usd, goalId],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (ws.length < 1) throw new Error('goal-boundary-gate test needs a seeded workspace');
  wsA = ws[0].id;
  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
});

after(async () => {
  if (ceIds.length) await su.query(`DELETE FROM workspace.cost_event WHERE event_id = ANY($1)`, [ceIds]);
  if (createdGoals.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdGoals]);
  await db.close();
  await su.end();
});

test('resolveGoalBoundarySignal: spend within the cap → not breached', async () => {
  const id = await makeGoal('In budget', boundary({ budgetUsdCents: 1000 }));
  await seedCost(id, 1.0); // 100¢ < 1000¢
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal((await resolveGoalBoundarySignal(db, id, NOW)).breached, false);
  });
});

test('resolveGoalBoundarySignal: an unbounded goal → not breached (nothing to escalate)', async () => {
  const id = await makeGoal('No boundary', undefined);
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal((await resolveGoalBoundarySignal(db, id, NOW)).breached, false);
  });
});

test('resolveGoalBoundarySignal: an exhausted budget reports budgetExhausted=true (the hard wall)', async () => {
  const id = await makeGoal('Exhausted', boundary({ budgetUsdCents: 200 }));
  await seedCost(id, 3.0); // 300¢ > 200¢
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const sig = await resolveGoalBoundarySignal(db, id, NOW);
    assert.equal(sig.breached, true);
    assert.equal(sig.budgetExhausted, true);
  });
});

test('resolveGoalBoundarySignal: an OVERDUE goal with no budget is breached but NOT budgetExhausted (soft, not wall)', async () => {
  const id = await makeGoal('Overdue soft', boundary({ deadline: '2020-01-01T00:00:00.000Z' }));
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const sig = await resolveGoalBoundarySignal(db, id, NOW);
    assert.equal(sig.breached, true);
    assert.equal(sig.budgetExhausted, false);
  });
});

test('resolveGoalBoundarySignal: an unknown goal id → not breached', async () => {
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal((await resolveGoalBoundarySignal(db, crypto.randomUUID(), NOW)).breached, false);
  });
});
