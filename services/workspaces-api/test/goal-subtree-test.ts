#!/usr/bin/env tsx
// Project RECURSION on real PG, under the app role (FORCE RLS). Locks the `kind` discriminator (project
// vs goal), the kind filter on list, and the RECURSIVE subtree rollup — a project aggregating its OWN +
// all descendants' cost/tasks across the parent_goal_id tree (D-GOAL-1). Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:goal-subtree

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import type { GoalKind } from '../src/modules/goals/domain/types';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdGoals: string[] = [];
const ceIds: string[] = [];
const btIds: string[] = [];
let wsA = '';
let db: any, repo: any;

async function makeGoal(title: string, kind: GoalKind, parentGoalId: string | null): Promise<string> {
  let id = '';
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const g = await repo.create({ title, kind, parentGoalId, detail: null, charter: {}, createdByPrincipalId: null });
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

async function seedTask(goalId: string, state: string): Promise<void> {
  const taskId = `t-${crypto.randomUUID()}`;
  btIds.push(taskId);
  const { insertTaskRecord } = await import('./helpers/task-records');
  await insertTaskRecord(su, { workspaceId: wsA, taskId, channelId: 'global', goalId, title: `task ${state}`, state });
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (ws.length < 1) throw new Error('goal-subtree test needs a seeded workspace');
  wsA = ws[0].id;
  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
});

after(async () => {
  if (btIds.length) await (await import('./helpers/task-records')).deleteTaskRecords(su, btIds);
  if (ceIds.length) await su.query(`DELETE FROM workspace.cost_event WHERE event_id = ANY($1)`, [ceIds]);
  // goals are records now (no parent FK, nothing cascades) — delete every id explicitly.
  if (createdGoals.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdGoals]);
  await db.close();
  await su.end();
});

test('create persists kind=project; the kind filter lists projects vs goals', async () => {
  const proj = await makeGoal('Q3 Growth', 'project', null);
  const leaf = await makeGoal('Ship referral loop', 'goal', proj);
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    assert.equal((await repo.findById(proj)).kind, 'project');
    assert.equal((await repo.findById(leaf)).kind, 'goal');
    const projects = await repo.list({ kind: 'project' });
    assert.ok(projects.some((g: any) => g.id === proj), 'project listed under kind=project');
    assert.ok(!projects.some((g: any) => g.id === leaf), 'leaf goal NOT listed under kind=project');
    const goals = await repo.list({ kind: 'goal' });
    assert.ok(goals.some((g: any) => g.id === leaf));
    assert.ok(!goals.some((g: any) => g.id === proj));
  });
});

test('subtreeRollup sums OWN + all descendants across the parent_goal_id tree', async () => {
  // project → [child1 → grandchild, child2]
  const proj = await makeGoal('Reduce churn', 'project', null);
  const child1 = await makeGoal('Onboarding revamp', 'goal', proj);
  const child2 = await makeGoal('Win-back campaign', 'goal', proj);
  const grand = await makeGoal('Email sequence', 'goal', child1);

  await seedCost(proj, 1.00);   // 100¢ on the project node itself
  await seedCost(child1, 2.00); // 200¢
  await seedCost(grand, 0.50);  // 50¢ (depth 2)
  await seedTask(child1, 'done');
  await seedTask(child2, 'open');
  await seedTask(grand, 'done');

  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const roll = await repo.subtreeRollup(proj);
    assert.equal(roll.goalCount, 4, 'project + 2 children + 1 grandchild');
    assert.equal(roll.costUsdCents, 350, '100 + 200 + 50 across the whole subtree');
    assert.equal(roll.tasksTotal, 3, 'tasks on children + grandchild roll up to the project');
    assert.equal(roll.tasksDone, 2);

    // A leaf with no children rolls up only itself.
    const leafRoll = await repo.subtreeRollup(child2);
    assert.equal(leafRoll.goalCount, 1, 'child2 has no descendants');
    assert.equal(leafRoll.tasksTotal, 1);
    assert.equal(leafRoll.costUsdCents, 0);

    // A mid-tree node includes its own descendants (child1 + grandchild).
    const midRoll = await repo.subtreeRollup(child1);
    assert.equal(midRoll.goalCount, 2, 'child1 + grandchild');
    assert.equal(midRoll.costUsdCents, 250, '200 + 50');
  });
});

test('subtreeRollup of an out-of-workspace / unknown goal is empty (goalCount 0)', async () => {
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const roll = await repo.subtreeRollup(crypto.randomUUID());
    assert.equal(roll.goalCount, 0);
    assert.equal(roll.costUsdCents, 0);
  });
});
