#!/usr/bin/env tsx
// The boundary LIVE STATE on real PG, under the app role (FORCE RLS). Locks that goalSpendUsdCents sums
// the per-goal cost spine, and that controller.getGoal returns the computed boundaryState (budget vs
// spend) — the read surface that makes the budget floor visible. Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:goal-boundary-state

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import type { GoalBoundary } from '../src/modules/goals/domain/types';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdGoals: string[] = [];
const ceIds: string[] = [];
let wsA = '';
let db: any, repo: any, controller: any;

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

function fakeRes(): any {
  const r: any = { code: 0, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (x: any) => { r.body = x; return r; };
  return r;
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (ws.length < 1) throw new Error('goal-boundary-state test needs a seeded workspace');
  wsA = ws[0].id;
  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  const { GoalController } = await import('../src/modules/goals/presentation/GoalController');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
  controller = new GoalController(repo, logger);
});

after(async () => {
  if (ceIds.length) await su.query(`DELETE FROM workspace.cost_event WHERE event_id = ANY($1)`, [ceIds]);
  if (createdGoals.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdGoals]);
  await db.close();
  await su.end();
});

test('goalSpendUsdCents sums the per-goal cost spine in cents', async () => {
  const id = await makeGoal('Budgeted', boundary({ budgetUsdCents: 1000 }));
  await seedCost(id, 1.5);
  await seedCost(id, 2.0); // $3.50 → 350¢
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal(await repo.goalSpendUsdCents(id), 350);
  });
});

test('getGoal returns the boundary + a computed budget state (soft when over softPct)', async () => {
  const id = await makeGoal('Approaching cap', boundary({ budgetUsdCents: 400, softPct: 80 }));
  await seedCost(id, 3.5); // 350¢ of a 400¢ cap = 87.5% → soft
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.getGoal({ params: { goalId: id }, path: '/x', query: {}, principal: { id: null } }, res);
  });
  assert.equal(res.code, 200);
  assert.deepEqual(res.body.data.goal.boundary.budgetUsdCents, 400);
  const bs = res.body.data.boundaryState;
  assert.equal(bs.budget.spentUsdCents, 350);
  assert.equal(bs.budget.state, 'soft');
  assert.equal(bs.budget.remainingUsdCents, 50);
  assert.equal(bs.breached, false);
});

test('getGoal: spend over the cap → breach (the pause-and-ask signal)', async () => {
  const id = await makeGoal('Over budget', boundary({ budgetUsdCents: 200 }));
  await seedCost(id, 3.0); // 300¢ > 200¢ → breach
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.getGoal({ params: { goalId: id }, path: '/x', query: {}, principal: { id: null } }, res);
  });
  const bs = res.body.data.boundaryState;
  assert.equal(bs.budget.state, 'breach');
  assert.equal(bs.breached, true);
});

test('getGoal: an unbounded goal returns boundaryState = null', async () => {
  const id = await makeGoal('No boundary', undefined);
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.getGoal({ params: { goalId: id }, path: '/x', query: {}, principal: { id: null } }, res);
  });
  assert.equal(res.body.data.goal.boundary, null);
  assert.equal(res.body.data.boundaryState, null);
});
