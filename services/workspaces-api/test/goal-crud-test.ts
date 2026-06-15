#!/usr/bin/env tsx
// next-UX P2 (M2) — PostgresGoalRepository CRUD UNDER THE APP ROLE (FORCE RLS), on real PG.
//
// Exercises create / findById / list (status + parent filters) / update via db.runInWorkspace, and
// locks the two repo-level invariants a metadata test can't reach:
//   • a sub-goal's parent must be IN THE SAME WORKSPACE (FK checks bypass RLS, so the repo guards it)
//     → ParentGoalNotFoundError;
//   • cross-workspace isolation — a goal created in wsA is invisible under wsB's context.
//
// Env: DATABASE_URL / GOAL_TEST_APP_URL (app role, RLS-subject) + SUPERUSER_DATABASE_URL (lookup +
// teardown). Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-crud

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdIds: string[] = [];
const ceIds: string[] = []; // cost_event event_ids seeded for the rollup test
const btIds: string[] = []; // board_task ids seeded for the rollup test
let wsA = '', wsB = '';
let db: any, repo: any;

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('goal-crud test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;
  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
});

after(async () => {
  if (btIds.length) await (await import('./helpers/task-records')).deleteTaskRecords(su, btIds);
  if (ceIds.length) await su.query(`DELETE FROM workspace.cost_event WHERE event_id = ANY($1)`, [ceIds]);
  if (createdIds.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdIds]);
  await db.close();
  await su.end();
});

const inWs = (ws: string, fn: () => Promise<void>) => db.runInWorkspace({ workspaceId: ws }, fn);

test('create persists the row + stamps defaults (status=proposed, charter={}, workspace)', async () => {
  await inWs(wsA, async () => {
    // The repo persists verbatim (input validation/trimming is the controller's job); it stamps the
    // workspace from the GUC and defaults status/charter from the migration.
    const g = await repo.create({ title: 'Ship v1', detail: 'the thing', createdByPrincipalId: null });
    createdIds.push(g.id);
    assert.equal(g.title, 'Ship v1');
    assert.equal(g.detail, 'the thing');
    assert.equal(g.status, 'proposed');
    assert.deepEqual(g.charter, {});
    assert.equal(g.parentGoalId, null);
    assert.equal(g.workspaceId, wsA, 'workspace_id stamped from the bound GUC, not the input');
  });
});

test('a sub-goal links to its in-workspace parent; list filters by status + parent', async () => {
  await inWs(wsA, async () => {
    const parent = await repo.create({ title: 'Parent', createdByPrincipalId: null });
    const child = await repo.create({ title: 'Child', parentGoalId: parent.id, createdByPrincipalId: null });
    createdIds.push(parent.id, child.id);
    assert.equal(child.parentGoalId, parent.id);

    const roots = await repo.list({ parentGoalId: null });
    assert.ok(roots.some((g: any) => g.id === parent.id), 'parent is a root');
    assert.ok(!roots.some((g: any) => g.id === child.id), 'child is NOT a root');

    const subs = await repo.list({ parentGoalId: parent.id });
    assert.deepEqual(subs.map((g: any) => g.id), [child.id], 'sub-goals of parent = [child]');

    const proposed = await repo.list({ status: 'proposed' });
    assert.ok(proposed.every((g: any) => g.status === 'proposed'));
  });
});

test('update patches status + charter and returns the new row', async () => {
  await inWs(wsA, async () => {
    const g = await repo.create({ title: 'To activate', createdByPrincipalId: null });
    createdIds.push(g.id);
    const updated = await repo.update(g.id, { status: 'active', charter: { objective: 'win' } });
    assert.equal(updated.status, 'active');
    assert.deepEqual(updated.charter, { objective: 'win' });
    assert.equal((await repo.findById(g.id)).status, 'active', 'persisted');
  });
});

test('a parent in ANOTHER workspace is rejected (ParentGoalNotFoundError)', async () => {
  let foreignParentId = '';
  await inWs(wsB, async () => {
    const g = await repo.create({ title: 'wsB goal', createdByPrincipalId: null });
    createdIds.push(g.id);
    foreignParentId = g.id;
  });
  await inWs(wsA, async () => {
    await assert.rejects(
      () => repo.create({ title: 'cross', parentGoalId: foreignParentId, createdByPrincipalId: null }),
      /not found in this workspace/,
    );
  });
});

test('cross-workspace isolation — a wsA goal is invisible under wsB context', async () => {
  let aId = '';
  await inWs(wsA, async () => {
    const g = await repo.create({ title: 'private to A', createdByPrincipalId: null });
    createdIds.push(g.id);
    aId = g.id;
  });
  await inWs(wsB, async () => {
    assert.equal(await repo.findById(aId), null, 'wsA goal must not be findable under wsB');
  });
});

test('rollups aggregate linked cost over the goal_id column; degrade to zeros otherwise', async () => {
  let funded = '', empty = '';
  await inWs(wsA, async () => {
    funded = (await repo.create({ title: 'funded goal', createdByPrincipalId: null })).id;
    empty = (await repo.create({ title: 'empty goal', createdByPrincipalId: null })).id;
    createdIds.push(funded, empty);
  });
  // Link two cost_events ($1.50 + $0.75 = $2.25 = 225¢) to the funded goal (seed via superuser).
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  for (const cents of [1.5, 0.75]) {
    const ev = crypto.randomUUID();
    ceIds.push(ev);
    await su.query(
      `INSERT INTO workspace.cost_event (event_id, workspace_id, agent_id, engine, model, mode, cost_usd, goal_id)
       VALUES ($1, $2, $3, 'claude', 'x', 'local', $4, $5)`,
      [ev, wsA, crypto.randomUUID(), cents, funded],
    );
  }
  // Link two board tasks (one done, one open) to the funded goal — from the board PG read-model.
  for (const [state, title] of [['done', 'shipped'], ['open', 'todo']] as const) {
    const taskId = `t-${crypto.randomUUID()}`;
    btIds.push(taskId);
    const { insertTaskRecord } = await import('./helpers/task-records');
    await insertTaskRecord(su, { workspaceId: wsA, taskId, channelId: 'global', goalId: funded, title, state });
  }

  await inWs(wsA, async () => {
    const rows = await repo.rollups();
    const byId = Object.fromEntries(rows.map((r: any) => [r.goalId, r]));
    assert.equal(byId[funded].costUsdCents, 225, 'summed in cents');
    assert.equal(byId[funded].tasksTotal, 2, 'two board tasks linked to the goal');
    assert.equal(byId[funded].tasksDone, 1, 'one of them is done');
    assert.equal(byId[funded].learnings, 0, 'nothing else linked → zero (graceful degrade)');
    assert.equal(byId[empty].costUsdCents, 0, 'an unlinked goal rolls up to zeros');
    assert.equal(byId[empty].tasksTotal, 0);
    assert.equal(byId[empty].approvals, 0);
  });
});
