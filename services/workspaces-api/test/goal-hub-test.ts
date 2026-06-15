#!/usr/bin/env tsx
// next-UX P2 (frame #f9) — the Goal HUB read, on real PG.
//
// Proves PostgresGoalRepository.hub(goalId) composes the threaded windows + the interleaved
// progress feed from the goal_id spine in one call:
//   1. each window returns the seeded rows for THE goal only (a decoy goal's rows never bleed),
//   2. window ordering puts open work first (tasks: non-done lead; approvals: pending lead),
//   3. the feed interleaves all four axes newest-first with typed kinds,
//   4. an unlinked goal returns empty windows + empty feed (graceful zero state).
//
// Seeding mirrors test:goal-stamping's su idiom (it owns the producer legs; this gate owns the read).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-hub

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import { Database } from '@nomik/platform';
import { PostgresGoalRepository } from '../src/modules/goals/infrastructure/PostgresGoalRepository';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const MARK = `goalhub-${crypto.randomUUID().slice(0, 8)}`;
let ws = '';
let goalId = '';
let decoyGoalId = '';
let emptyGoalId = '';
let resolveGoalId = '';
let workflowId = '';
let ownerPid = '';
let agentMember: { principal_id: string; agent_id: string } | undefined;
let db: Database;

const taskIds = [`t-${MARK}-open`, `t-${MARK}-done`];

before(async () => {
  await su.connect();
  ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows[0]?.id;
  assert.ok(ws, 'needs a seeded workspace');
  const { insertGoalRecord } = await import('./helpers/goal-records');
  const mkGoal = (title: string) => insertGoalRecord(su, { workspaceId: ws, title, status: 'active' });
  goalId = await mkGoal(`hub gate ${MARK}`);
  decoyGoalId = await mkGoal(`hub decoy ${MARK}`);
  emptyGoalId = await mkGoal(`hub empty ${MARK}`);
  resolveGoalId = await mkGoal(`hub resolve ${MARK}`);

  // Tasks — one open (newer), one done (older): the window must lead with the open one.
  const { insertTaskRecord } = await import('./helpers/task-records');
  const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  await insertTaskRecord(su, { workspaceId: ws, taskId: taskIds[0], channelId: 'general', goalId, title: `open task ${MARK}`, state: 'open', owners: [`p-crew-${MARK}`], taskUpdatedAt: ago(60) });
  await insertTaskRecord(su, { workspaceId: ws, taskId: taskIds[1], channelId: 'general', goalId, title: `done task ${MARK}`, state: 'done', owners: [], taskUpdatedAt: ago(30) });
  await insertTaskRecord(su, { workspaceId: ws, taskId: `t-${MARK}-decoy`, channelId: 'general', goalId: decoyGoalId, title: `decoy task ${MARK}`, state: 'open', owners: [`p-decoy-${MARK}`], taskUpdatedAt: ago(0) });
  // Approval (pending, with a summary the window + feed surface).
  await su.query(
    `INSERT INTO workspace.action_approval (id, workspace_id, requester_id, action, risk_category, gate_level, status, goal_id, created_at, expires_at)
     VALUES ($1, $2, 'agent:${MARK}', $3::jsonb, 'outbound', 'approval', 'pending', $4, now() - interval '2 minutes', now() + interval '1 day')`,
    [`appr-${MARK}`, ws, JSON.stringify({ kind: 'adhoc', summary: `refund ${MARK}` }), goalId],
  );
  // Workflow + version + a completed run (newest event of all → must lead the feed).
  workflowId = (await su.query(
    `INSERT INTO workspace.workflow (id, workspace_id, name, trigger_kind, author_kind, author_id)
     VALUES (gen_random_uuid(), $1, $2, 'manual', 'human', $3) RETURNING id`,
    [ws, `wf ${MARK}`, crypto.randomUUID()],
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workflow_version (workflow_id, version, workspace_id, spec, spec_hash, created_by)
     VALUES ($1, 1, $2, '{}'::jsonb, 'h', 'test')`,
    [workflowId, ws],
  );
  await su.query(
    `INSERT INTO workspace.workflow_run (id, workspace_id, workflow_id, version, status, trigger_source, goal_id, started_at, completed_at)
     VALUES (gen_random_uuid(), $1, $2, 1, 'success', 'manual', $3, now() - interval '10 seconds', now())`,
    [ws, workflowId, goalId],
  );
  // Learning.
  await su.query(
    `INSERT INTO workspace.knowledge_item (workspace_id, type, title, body, status, goal_id, created_at)
     VALUES ($1, 'learning', 'learning ${MARK}', 'body', 'active', $2, now() - interval '3 minutes')`,
    [ws, goalId],
  );

  // ── frame f10 — REAL actor rows on a dedicated goal, attributed to existing members of `ws`, so the
  //    server-side resolve pass lands real kinds (read under the member's principal context below). ──
  ownerPid = (await su.query(
    `SELECT principal_id FROM workspace.workspace_members WHERE workspace_id = $1 AND role = 'owner' LIMIT 1`, [ws],
  )).rows[0]?.principal_id ?? '';
  agentMember = (await su.query(
    `SELECT m.principal_id, p.agent_id FROM workspace.workspace_members m
       JOIN identity.principals p ON p.id = m.principal_id
      WHERE m.workspace_id = $1 AND p.type = 'agent' AND p.agent_id IS NOT NULL LIMIT 1`, [ws],
  )).rows[0];
  // Approval raised BY the human owner (requester_id = a principal id) → must resolve kind:'human'.
  if (ownerPid) await su.query(
    `INSERT INTO workspace.action_approval (id, workspace_id, requester_id, action, risk_category, gate_level, status, goal_id, created_at, expires_at)
     VALUES ($1, $2, $3, $4::jsonb, 'outbound', 'approval', 'pending', $5, now(), now() + interval '1 day')`,
    [`appr-res-${MARK}`, ws, ownerPid, JSON.stringify({ kind: 'adhoc', summary: `res ${MARK}` }), resolveGoalId],
  );
  // Agent-authored task (created_by = an agent_id) + agent-triggered run (trigger_source = a PRINCIPAL
  // id behind `agent:` — the live drift) → both must resolve kind:'agent'; crew lifts the agent owner.
  if (agentMember) {
    const { insertTaskRecord } = await import('./helpers/task-records');
    await insertTaskRecord(su, {
      workspaceId: ws, taskId: `t-${MARK}-res`, channelId: 'general', goalId: resolveGoalId,
      title: `res task ${MARK}`, state: 'open', owners: [agentMember.agent_id],
      createdBy: agentMember.agent_id, taskUpdatedAt: new Date().toISOString(),
    });
    await su.query(
      `INSERT INTO workspace.workflow_run (id, workspace_id, workflow_id, version, status, trigger_source, goal_id, started_at, completed_at)
       VALUES (gen_random_uuid(), $1, $2, 1, 'success', $3, $4, now() - interval '5 seconds', now())`,
      [ws, workflowId, `agent:${agentMember.principal_id}`, resolveGoalId],
    );
  }
  db = new Database(undefined, logger);
});

after(async () => {
  for (const sql of [
    `DELETE FROM workspace.record WHERE object_type = 'task' AND fields->>'task_id' LIKE 't-${MARK}-%'`,
    `DELETE FROM workspace.action_approval WHERE id LIKE 'appr-%${MARK}'`,
    `DELETE FROM workspace.workflow_run WHERE workflow_id = $1`,
    `DELETE FROM workspace.workflow_version WHERE workflow_id = $1`,
    `DELETE FROM workspace.workflow WHERE id = $1`,
    `DELETE FROM workspace.knowledge_item WHERE title = 'learning ${MARK}'`,
    `DELETE FROM workspace.record WHERE object_type = 'goal' AND fields->>'title' LIKE 'hub %${MARK}'`,
  ]) await su.query(sql, sql.includes('$1') ? [workflowId] : []).catch(() => undefined);
  await db?.close();
  await su.end();
});

const repo = () => new PostgresGoalRepository(db, logger);
const hubOf = (id: string) => db.runInWorkspace({ workspaceId: ws }, () => repo().hub(id));
const hubAs = (id: string, principalId: string) => db.runInWorkspace({ workspaceId: ws, principalId }, () => repo().hub(id));

test('windows return THE goal\'s rows only, open work first', async () => {
  const hub = await hubOf(goalId);
  assert.equal(hub.tasks.length, 2, 'both linked tasks, decoy excluded');
  assert.equal(hub.tasks[0].taskId, taskIds[0], 'open task leads (done sinks despite being newer)');
  assert.equal(hub.tasks[1].state, 'done');
  assert.ok(hub.tasks.every((t) => !t.title.includes('decoy')), 'decoy goal rows never bleed');
  assert.equal(hub.approvals.length, 1);
  assert.equal(hub.approvals[0].summary, `refund ${MARK}`, 'summary lifted from the action jsonb');
  assert.equal(hub.approvals[0].status, 'pending');
  assert.equal(hub.runs.length, 1);
  assert.equal(hub.runs[0].status, 'success');
  assert.equal(hub.learnings.length, 1);
  assert.equal(hub.learnings[0].type, 'learning');
  // Crew (frame f10) — the seeded owners are sentinel ids (not real principals) AND there's no request
  // principal in this read, so they resolve to nothing and are dropped: an unattributable owner is
  // never rendered as a phantom. Real resolution is the principal-bound test below.
  assert.equal(hub.crew.length, 0, 'unresolvable sentinel owners are dropped, not rendered');
  // Every feed row carries a resolved actor (here all degrade to system — no principal context); the
  // marker is wired end-to-end and never crashes on the sentinel/legacy actor shapes.
  assert.ok(hub.feed.every((f) => f.actor !== null && ['human', 'agent', 'system'].includes(f.actor.kind)),
    'every feed row carries a resolved actor');
});

test('feed + crew actors resolve to REAL kinds under the request principal (frame f10)', async () => {
  if (!ownerPid) { console.log('# no owner member in the seed workspace — skipping real-resolution assertions'); return; }
  const hub = await hubAs(resolveGoalId, ownerPid);
  // The approval was raised by the human owner (requester_id = a principal id) → resolves kind:'human'.
  const approval = hub.feed.find((f) => f.kind === 'approval');
  assert.equal(approval?.actor?.kind, 'human', 'a principal-id actor resolves to the human owner, not "system"');
  assert.equal(approval?.actor?.principalId, ownerPid, 'the resolved actor carries the principal id');
  if (agentMember) {
    // board_task.created_by is an AGENT id; trigger_source is `agent:<principalId>` — both → kind:'agent'.
    assert.equal(hub.feed.find((f) => f.kind === 'task')?.actor?.kind, 'agent', 'an agent_id actor resolves to the agent (the records-U3 trap, closed)');
    assert.equal(hub.feed.find((f) => f.kind === 'run')?.actor?.kind, 'agent', 'trigger_source agent:<principalId> resolves to the agent');
    assert.ok(hub.crew.some((c) => c.kind === 'agent' && c.principalId), 'crew lifts the agent owner, resolved to a real principal');
  } else {
    console.log('# no agent member in the seed workspace — skipping agent-kind assertions');
  }
});

test('the feed interleaves all four axes newest-first with typed kinds', async () => {
  const hub = await hubOf(goalId);
  // Seeded clock: run (now) > done-task (-30s) > open-task (-1m) > approval (-2m) > learning (-3m).
  assert.deepEqual(hub.feed.map((f) => f.kind), ['run', 'task', 'task', 'approval', 'learning']);
  const times = hub.feed.map((f) => new Date(f.at).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => b - a), 'strictly newest-first');
  assert.equal(hub.feed[3].title, `refund ${MARK}`);
});

test('an unlinked goal reads as a graceful zero state', async () => {
  const hub = await hubOf(emptyGoalId);
  assert.deepEqual(
    [hub.tasks.length, hub.approvals.length, hub.runs.length, hub.learnings.length, hub.feed.length],
    [0, 0, 0, 0, 0],
  );
});
