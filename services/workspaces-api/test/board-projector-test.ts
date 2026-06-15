#!/usr/bin/env tsx
// next-UX P3 — BoardTaskProjector.apply() projection logic on real PG. apply() is the verifiable core
// of the NATS consumer (the per-workspace-account/durable-consumer machinery mirrors CostConsumer):
// given a board.task.updated event, upsert a TASK RECORD (workspace.record, object_type='task' —
// BOARD-ON-RECORDS Stage A) under RLS, LAST-WRITER-WINS by the task's updatedAt so at-least-once /
// out-of-order redelivery converges. Driven directly (no NATS).
//
// Env: SUPERUSER_DATABASE_URL (cleanup) + GOAL_TEST_APP_URL / DATABASE_URL (app role, RLS-subject —
// apply() runs runInWorkspace under it). Run: pnpm --filter @agentworkspace/workspaces-api run test:board-projector

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const taskId = `t-${crypto.randomUUID()}`;
const goalId = crypto.randomUUID();
let wsA = '';
let projector: any;

// A board.task.updated event (the lossy wire subset apply() reads).
const ev = (state: string, updatedAt: string, extra: Record<string, unknown> = {}) => ({
  workspaceId: wsA,
  task: { id: taskId, channelId: 'global', title: 'a task', state, updatedAt, goalId, owners: ['agent-x'], ...extra },
});

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (ws.length < 1) throw new Error('board-projector test needs a seeded workspace');
  wsA = ws[0].id;
  const { deleteTaskRecords } = await import('./helpers/task-records');
  await deleteTaskRecords(su, [taskId]);
  const { Database } = await import('@nomik/platform');
  const { BoardTaskProjector } = await import('../src/modules/board/infrastructure/BoardTaskProjector');
  projector = new BoardTaskProjector(new Database(undefined, logger), 'nats://unused', 'unused-seed', logger);
});

after(async () => {
  const { deleteTaskRecords } = await import('./helpers/task-records');
  await deleteTaskRecords(su, [taskId]);
  await projector?.['db']?.close?.();
  await su.end();
});

// Task records (Stage A): state = the status column; goal_id/owners live in fields.
const rowState = async () =>
  (await su.query(
    `SELECT status AS state, fields->>'goal_id' AS goal_id, fields->'owners' AS owners
     FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = $1`,
    [taskId],
  )).rows;

test('apply upserts the task into the read-model (state, goal_id, owners)', async () => {
  await projector.apply(ev('open', '2026-06-06T10:00:00.000Z'));
  const rows = await rowState();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'open');
  assert.equal(rows[0].goal_id, goalId);
  assert.deepEqual(rows[0].owners, ['agent-x']);
});

test('last-writer-wins — a NEWER event updates state in place (one row)', async () => {
  await projector.apply(ev('done', '2026-06-06T11:00:00.000Z'));
  const rows = await rowState();
  assert.equal(rows.length, 1, 'still one row');
  assert.equal(rows[0].state, 'done');
});

test('last-writer-wins — an OLDER (out-of-order) redelivery does NOT overwrite', async () => {
  await projector.apply(ev('blocked', '2026-06-06T09:00:00.000Z')); // earlier than the 'done' event
  assert.equal((await rowState())[0].state, 'done', 'newer state preserved');
});

test('a malformed event (no task id) is skipped, not thrown', async () => {
  await projector.apply({ workspaceId: wsA, task: { channelId: 'global', title: 'x', state: 'open' } });
  // No new row, no error — the existing task is untouched.
  assert.equal((await rowState()).length, 1);
});

test('a non-uuid goalId is stored as NULL (defensive)', async () => {
  const t2 = `t-${crypto.randomUUID()}`;
  await projector.apply({ workspaceId: wsA, task: { id: t2, channelId: 'global', title: 'y', state: 'open', goalId: 'not-a-uuid', updatedAt: '2026-06-06T12:00:00.000Z' } });
  const r = (await su.query(`SELECT fields->>'goal_id' AS goal_id FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = $1`, [t2])).rows;
  const { deleteTaskRecords } = await import('./helpers/task-records');
  await deleteTaskRecords(su, [t2]);
  assert.equal(r[0].goal_id, null, 'invalid goalId rejected → NULL, not a cast error');
});

test('B0 lossless mirror — details/acceptance/deps/reviewers/artifacts land in fields', async () => {
  const t3 = `t-${crypto.randomUUID()}`;
  await projector.apply({ workspaceId: wsA, task: {
    id: t3, channelId: 'global', title: 'full task', state: 'open', updatedAt: '2026-06-06T13:00:00.000Z',
    details: 'the why and the how', acceptanceCriteria: ['compiles', 'tests pass'],
    dependsOn: [taskId], reviewers: ['agent-r'], artifacts: ['/workspace/projects/x/README.md'],
  } });
  const r = (await su.query(
    `SELECT fields->>'details' AS details, fields->'acceptance_criteria' AS ac, fields->'depends_on' AS deps,
            fields->'reviewers' AS reviewers, fields->'artifacts' AS artifacts
     FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' = $1`, [t3],
  )).rows;
  const { deleteTaskRecords } = await import('./helpers/task-records');
  await deleteTaskRecords(su, [t3]);
  assert.equal(r[0].details, 'the why and the how');
  assert.deepEqual(r[0].ac, ['compiles', 'tests pass']);
  assert.deepEqual(r[0].deps, [taskId]);
  assert.deepEqual(r[0].reviewers, ['agent-r']);
  assert.deepEqual(r[0].artifacts, ['/workspace/projects/x/README.md']);
});
