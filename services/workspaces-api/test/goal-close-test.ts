#!/usr/bin/env tsx
// next-UX P3 (M3) — the goal OUTCOME LOOP on real PG, under the app role (FORCE RLS). Drives the repo
// (close / boardProgress / re-open-clears-verdict) AND the controller (the terminal-status guard +
// the full closeGoal path that computes the verdict server-side). Locks the security invariant: a
// goal reaches a terminal status ONLY through close(), so a 2-D verdict is always recorded and
// `achievement` is never client/agent-asserted.
//
// Env: DATABASE_URL / GOAL_TEST_APP_URL (app role, RLS-subject) + SUPERUSER_DATABASE_URL (setup +
// board_task seed + teardown). Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-close

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import { gradeVerdict } from '../src/modules/goals/domain/verdict';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdGoals: string[] = [];
const btIds: string[] = [];
// closed_by_principal_id is a UUID column (a real principal id) — use valid uuids, not 'p-1'.
const P1 = crypto.randomUUID();
const PX = crypto.randomUUID();
let wsA = '', wsB = '';
let db: any, repo: any, controller: any;

async function makeGoal(ws: string, title: string): Promise<string> {
  let id = '';
  await db.runInWorkspace({ workspaceId: ws }, async () => {
    const g = await repo.create({ title, detail: null, parentGoalId: null, charter: {}, createdByPrincipalId: null });
    id = g.id;
  });
  createdGoals.push(id);
  return id;
}

async function seedTask(ws: string, goalId: string, state: string): Promise<void> {
  const taskId = `t-${crypto.randomUUID()}`;
  const { insertTaskRecord } = await import('./helpers/task-records');
  await insertTaskRecord(su, { workspaceId: ws, taskId, channelId: 'global', goalId, title: `task ${state}`, state });
  btIds.push(taskId);
}

function fakeRes(): any {
  const r: any = { code: 0, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('goal-close test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;

  const { Database } = await import('@nomik/platform');
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  const { GoalController } = await import('../src/modules/goals/presentation/GoalController');
  db = new Database(undefined, logger);
  repo = new PostgresGoalRepository(db, logger);
  controller = new GoalController(repo, logger);
});

after(async () => {
  if (btIds.length) await (await import('./helpers/task-records')).deleteTaskRecords(su, btIds);
  if (createdGoals.length) await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [createdGoals]);
  await db.close();
  await su.end();
});

test('close done with no board tasks → success / unmeasured; verdict persisted', async () => {
  const id = await makeGoal(wsA, 'Ship billing');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const shipped = await repo.boardProgress(id);
    const closed = await repo.close(id, 'done', gradeVerdict({ outcome: 'done', shipped, achievement: 'unmeasured' }), P1);
    assert.equal(closed.status, 'done');
    assert.equal(closed.verdict.completion, 'success'); // no board evidence → trust the close call
    assert.equal(closed.verdict.achievement, 'unmeasured');
    assert.deepEqual(closed.verdict.shipped, { done: 0, total: 0 });
    assert.ok(closed.closedAt, 'closed_at stamped');
    assert.equal(closed.closedByPrincipalId, P1);
    const refetched = await repo.findById(id);
    assert.equal(refetched.verdict.completion, 'success', 'verdict round-trips from the JSONB column');
  });
});

test('close abandoned → completion missed; the note is kept (blameless)', async () => {
  const id = await makeGoal(wsA, 'Scrap the redesign');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const verdict = gradeVerdict({ outcome: 'abandoned', shipped: await repo.boardProgress(id), achievement: 'unmeasured', note: 'priorities shifted' });
    const closed = await repo.close(id, 'abandoned', verdict, null);
    assert.equal(closed.status, 'abandoned');
    assert.equal(closed.verdict.completion, 'missed');
    assert.equal(closed.verdict.note, 'priorities shifted');
  });
});

test('boardProgress drives completion: 1 of 2 tasks done → partial', async () => {
  const id = await makeGoal(wsA, 'Migrate the API');
  await seedTask(wsA, id, 'done');
  await seedTask(wsA, id, 'in_progress');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const shipped = await repo.boardProgress(id);
    assert.deepEqual(shipped, { done: 1, total: 2 }, 'boardProgress counts done/total under RLS');
    const closed = await repo.close(id, 'done', gradeVerdict({ outcome: 'done', shipped, achievement: 'unmeasured' }), null);
    assert.equal(closed.verdict.completion, 'partial');
    assert.deepEqual(closed.verdict.shipped, { done: 1, total: 2 });
  });
});

test('re-opening (PATCH status → active) clears the verdict + close metadata', async () => {
  const id = await makeGoal(wsA, 'Reopen me');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await repo.close(id, 'done', gradeVerdict({ outcome: 'done', shipped: { done: 0, total: 0 }, achievement: 'unmeasured' }), P1);
    const reopened = await repo.update(id, { status: 'active' });
    assert.equal(reopened.status, 'active');
    assert.equal(reopened.verdict, null, 'verdict cleared on re-open');
    assert.equal(reopened.closedAt, null, 'closed_at cleared');
    assert.equal(reopened.closedByPrincipalId, null, 'closed_by cleared');
  });
});

test('the open PATCH cannot set a terminal status — 422, the goal stays open', async () => {
  const id = await makeGoal(wsA, 'Guard me');
  const res = fakeRes();
  await controller.updateGoal({ params: { goalId: id }, body: { status: 'done' }, path: '/x', query: {}, principal: { id: 'p1' } }, res);
  assert.equal(res.code, 422, 'PATCH status=done is rejected — must close()');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const g = await repo.findById(id);
    assert.equal(g.status, 'proposed', 'guard ran before any write');
    assert.equal(g.verdict, null);
  });
});

test('controller.closeGoal computes the verdict server-side (boardProgress → grade → close)', async () => {
  const id = await makeGoal(wsA, 'Full path');
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.closeGoal({ params: { goalId: id }, body: { outcome: 'done', note: 'done deal' }, path: '/x', query: {}, principal: { id: PX } }, res);
  });
  assert.equal(res.code, 200);
  const goal = res.body.data.goal;
  assert.equal(goal.status, 'done');
  assert.equal(goal.verdict.completion, 'success');
  assert.equal(goal.verdict.achievement, 'unmeasured', 'achievement is platform-read, NOT from the body');
  assert.equal(goal.verdict.note, 'done deal');
  assert.ok(goal.closedAt);
});

test('RLS: closing a wsB goal under wsA scope finds nothing (null)', async () => {
  const idB = await makeGoal(wsB, 'B goal');
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const closed = await repo.close(idB, 'done', gradeVerdict({ outcome: 'done', shipped: { done: 0, total: 0 }, achievement: 'unmeasured' }), null);
    assert.equal(closed, null, 'wsA cannot close wsB’s goal');
  });
});
