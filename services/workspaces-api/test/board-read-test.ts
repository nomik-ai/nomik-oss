#!/usr/bin/env tsx
// next-UX P3 — PostgresBoardRepository.listTasks() over the board read-model, under the app role
// (FORCE RLS), on real PG. Proves the read API the board surfaces consume: goal / channel / state
// filters + the projected view shape + cross-workspace isolation.
//
// Env: SUPERUSER_DATABASE_URL (seed) + GOAL_TEST_APP_URL / DATABASE_URL (app role, RLS-subject).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:board-read

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const goalA = crypto.randomUUID();
const ids = { goalDone: `t-${crypto.randomUUID()}`, goalOpen: `t-${crypto.randomUUID()}`, unattributed: `t-${crypto.randomUUID()}`, wsB: `t-${crypto.randomUUID()}` };
let wsA = '', wsB = '';
let db: any, repo: any;

async function seed(taskId: string, ws: string, opts: { goalId?: string; channel?: string; state?: string } = {}) {
  const { insertTaskRecord } = await import('./helpers/task-records');
  await insertTaskRecord(su, {
    workspaceId: ws, taskId, channelId: opts.channel ?? 'global', title: 'task',
    state: opts.state ?? 'open', goalId: opts.goalId ?? null, owners: ['agent-x'],
  });
}

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('board-read test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;
  await (await import('./helpers/task-records')).deleteTaskRecords(su, Object.values(ids));

  await seed(ids.goalDone, wsA, { goalId: goalA, state: 'done', channel: 'grp.x' });
  await seed(ids.goalOpen, wsA, { goalId: goalA, state: 'open', channel: 'global' });
  await seed(ids.unattributed, wsA, { state: 'open', channel: 'global' });
  await seed(ids.wsB, wsB, { state: 'open' });

  const { Database } = await import('@nomik/platform');
  const { PostgresBoardRepository } = await import('../src/modules/board/infrastructure/PostgresBoardRepository');
  db = new Database(undefined, logger);
  repo = new PostgresBoardRepository(db, logger);
});

after(async () => {
  await (await import('./helpers/task-records')).deleteTaskRecords(su, Object.values(ids));
  await db.close();
  await su.end();
});

const inWs = (ws: string, fn: () => Promise<void>) => db.runInWorkspace({ workspaceId: ws }, fn);
const taskIds = (rows: any[]) => rows.map((r) => r.taskId).sort();
const mine = [ids.goalDone, ids.goalOpen, ids.unattributed].sort();

test('listTasks() returns the workspace’s tasks (RLS) with the projected view shape', async () => {
  await inWs(wsA, async () => {
    const rows = await repo.listTasks({});
    const got = rows.filter((r: any) => Object.values(ids).includes(r.taskId));
    assert.deepEqual(taskIds(got), mine, 'only wsA tasks (wsB excluded by RLS)');
    const one = rows.find((r: any) => r.taskId === ids.goalDone);
    assert.equal(one.state, 'done');
    assert.equal(one.channelId, 'grp.x');
    assert.deepEqual(one.owners, ['agent-x']);
  });
});

test('goal filter — goal=<uuid> returns only that goal’s tasks; goal=none the unattributed', async () => {
  await inWs(wsA, async () => {
    const byGoal = await repo.listTasks({ goalId: goalA });
    assert.deepEqual(taskIds(byGoal.filter((r: any) => Object.values(ids).includes(r.taskId))), [ids.goalDone, ids.goalOpen].sort());

    const unattr = await repo.listTasks({ goalId: null });
    const ours = unattr.filter((r: any) => Object.values(ids).includes(r.taskId));
    assert.ok(ours.some((r: any) => r.taskId === ids.unattributed));
    assert.ok(!ours.some((r: any) => r.goalId !== null), 'goal=none excludes attributed tasks');
  });
});

test('channel + state filters', async () => {
  await inWs(wsA, async () => {
    const global = await repo.listTasks({ channelId: 'global' });
    assert.deepEqual(taskIds(global.filter((r: any) => Object.values(ids).includes(r.taskId))), [ids.goalOpen, ids.unattributed].sort());

    const done = await repo.listTasks({ state: 'done' });
    assert.deepEqual(taskIds(done.filter((r: any) => Object.values(ids).includes(r.taskId))), [ids.goalDone]);
  });
});

test('a wsA task is invisible under wsB context (RLS)', async () => {
  await inWs(wsB, async () => {
    const rows = await repo.listTasks({});
    assert.ok(!rows.some((r: any) => r.taskId === ids.goalDone), 'wsA task not visible under wsB');
  });
});
