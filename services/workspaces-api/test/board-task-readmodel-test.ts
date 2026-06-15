#!/usr/bin/env tsx
// next-UX P3 (M2/M3) — the board PG read-model contract (mig 208, wiring 04-work.md N5). KV stays
// system-of-record; this proves the QUERYABLE MIRROR behaves on real PG:
//   1. RLS — task records isolate by workspace under the app role; unbound is fail-closed.
//   2. ROLLUP SHAPE — the tasks-done-per-goal query (count WHERE goal_id AND state='done') the goal
//      rollup will join — proven over seeded rows.
//   3. LAST-WRITER-WINS — the projector upsert (ON CONFLICT (task_id) DO UPDATE) replaces in place;
//      a task is one row keyed by its KV id, not appended.
//
// Env: SUPERUSER_DATABASE_URL (seed) + GOAL_TEST_APP_URL / DATABASE_URL (app role, RLS-subject).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:board-task-readmodel

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APP = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

const su = new pg.Client({ connectionString: SUPER });
const app = new pg.Client({ connectionString: APP });

const goalA = crypto.randomUUID();
const tasks = { done: `t-${crypto.randomUUID()}`, open: `t-${crypto.randomUUID()}`, wsB: `t-${crypto.randomUUID()}` };
let wsA = '', wsB = '';

async function seedTask(taskId: string, ws: string, opts: { goalId?: string; state?: string; title?: string } = {}) {
  // Task records (Stage A): upsert via the helper (the mig-259 unique key replaces ON CONFLICT (task_id)).
  const { insertTaskRecord } = await import('./helpers/task-records');
  await insertTaskRecord(su, { workspaceId: ws, taskId, channelId: 'global', goalId: opts.goalId ?? null, title: opts.title ?? 'task', state: opts.state ?? 'open' });
}

before(async () => {
  await su.connect();
  await app.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('board-task test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;
  await (await import('./helpers/task-records')).deleteTaskRecords(su, Object.values(tasks));
  await su.query(`DELETE FROM workspace.record WHERE id = $1`, [goalA]);

  const { insertGoalRecord } = await import('./helpers/goal-records');
  await insertGoalRecord(su, { id: goalA, workspaceId: wsA, title: 'board goal' });

  await seedTask(tasks.done, wsA, { goalId: goalA, state: 'done', title: 'shipped' });
  await seedTask(tasks.open, wsA, { goalId: goalA, state: 'open', title: 'todo' });
  await seedTask(tasks.wsB, wsB, { state: 'open' });
});

after(async () => {
  await (await import('./helpers/task-records')).deleteTaskRecords(su, Object.values(tasks));
  await su.query(`DELETE FROM workspace.record WHERE id = $1`, [goalA]);
  await su.end();
  await app.end();
});

test('RLS — the app role sees only the active workspace’s task records; unbound is fail-closed', async () => {
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const ids = (await app.query(`SELECT fields->>'task_id' AS task_id FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = ANY($1)`, [Object.values(tasks)])).rows.map((r: any) => r.task_id);
  assert.ok(ids.includes(tasks.done) && ids.includes(tasks.open), 'wsA tasks visible');
  assert.ok(!ids.includes(tasks.wsB), 'wsB task must NOT be visible under wsA');

  await app.query(`SELECT set_config('app.current_workspace', '', false)`);
  const n = (await app.query(`SELECT count(*)::int AS n FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = ANY($1)`, [Object.values(tasks)])).rows[0].n;
  assert.equal(n, 0, 'no workspace bound ⇒ fail-closed');
});

test('rollup shape — tasks-done-per-goal counts only status=done linked to the goal', async () => {
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const r = (await app.query(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE status = 'done')::int AS done
     FROM workspace.record WHERE object_type = 'task' AND fields->>'goal_id' = $1`,
    [goalA],
  )).rows[0];
  assert.equal(r.total, 2, 'two tasks linked to the goal');
  assert.equal(r.done, 1, 'one of them is done');
});

test('last-writer-wins — re-projecting a task id replaces in place (one row)', async () => {
  await seedTask(tasks.open, wsA, { goalId: goalA, state: 'in_progress', title: 'todo' });
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const rows = (await app.query(`SELECT status AS state FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = $1`, [tasks.open])).rows;
  assert.equal(rows.length, 1, 'still exactly one row for the task id');
  assert.equal(rows[0].state, 'in_progress', 'state updated in place');
});
