#!/usr/bin/env tsx
// next-UX P2 — the goal_id PRODUCER chain, end to end on real PG (the C4 stamps + the C2 read).
//
// The goal spine's columns (mig 207) existed with ZERO writers — every rollup read 0/0 by design.
// This gate proves each producer now stamps the turn's goal AND that the read side (the Goal HUB's
// rollups query) lights up from those stamps:
//   1. COST      — PostgresCostLedgerRepository.insert(goalId) → cost_event.goal_id + the
//                  cost_rollup goal bucket (cost-by-goal).
//   2. KNOWLEDGE — WriteKnowledgeUseCase(goalId) → knowledge_item.goal_id (goal learnings).
//   3. APPROVALS — ActionApprovalRepository.create(goalId) → action_approval.goal_id.
//   4. WORKFLOWS — PostgresWorkflowRepository.createRun(goalId) → workflow_run.goal_id.
//   5. THE READ  — PostgresGoalRepository.rollups() aggregates all of it nonzero (plus the board
//                  read-model axis, seeded directly — the projector's goalId mapping pre-existed).
//
// The in-sandbox legs (asTools goalId overwrite → board_task_create / memory_record / approval_
// request) are covered by the engine's asTools tests + the schemas' internal-field contract; this
// gate is the SQL truth those legs land on.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-stamping

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const MODEL = `goalstamp-${crypto.randomUUID()}`; // unique marker → clean teardown
const TAG = 'test:goal-stamping';
const agentId = crypto.randomUUID();
let ws = '';
let goalId = '';
let workflowId = '';
let runId = '';
let approvalId = '';
const boardTaskIds = [`t-${crypto.randomUUID()}`, `t-${crypto.randomUUID()}`];
let db: any;

before(async () => {
  await su.connect();
  const wsr = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (wsr.length < 1) throw new Error('goal-stamping test needs a seeded workspace');
  ws = wsr[0].id;
  // The goal every producer stamps. Seeded as a goal RECORD — goal CRUD has its own gate (test:goal-crud).
  const { insertGoalRecord } = await import('./helpers/goal-records');
  goalId = await insertGoalRecord(su, { workspaceId: ws, title: `goal-stamping gate ${MODEL}`, status: 'active' });
  // Minimal workflow + version rows so createRun's composite FK (workflow_id, version) holds.
  workflowId = (await su.query(
    `INSERT INTO workspace.workflow (id, workspace_id, name, trigger_kind, author_kind, author_id)
     VALUES (gen_random_uuid(), $1, $2, 'manual', 'human', $3) RETURNING id`,
    [ws, `wf ${MODEL}`, crypto.randomUUID()],
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workflow_version (workflow_id, version, workspace_id, spec, spec_hash, created_by)
     VALUES ($1, 1, $2, '{}'::jsonb, $3, 'test')`,
    [workflowId, ws, MODEL],
  );
  const { Database } = await import('@nomik/platform');
  db = new Database(undefined, logger);
});

after(async () => {
  // Reverse-dependency teardown; goal last (the stamps soft-FK it).
  await su.query(`DELETE FROM workspace.cost_event WHERE model = $1`, [MODEL]);
  await su.query(`DELETE FROM workspace.cost_rollup WHERE model = $1`, [MODEL]);
  await su.query(`DELETE FROM workspace.knowledge_item WHERE workspace_id = $1 AND tags @> $2::jsonb`, [ws, JSON.stringify([TAG])]);
  if (approvalId) await su.query(`DELETE FROM workspace.action_approval WHERE id = $1`, [approvalId]);
  if (runId) await su.query(`DELETE FROM workspace.workflow_run WHERE id = $1`, [runId]);
  await (await import('./helpers/task-records')).deleteTaskRecords(su, boardTaskIds);
  if (workflowId) await su.query(`DELETE FROM workspace.workflow_version WHERE workflow_id = $1`, [workflowId]);
  if (workflowId) await su.query(`DELETE FROM workspace.workflow WHERE id = $1`, [workflowId]);
  if (goalId) await su.query(`DELETE FROM workspace.record WHERE id = $1`, [goalId]);
  await db?.close();
  await su.end();
});

test('cost: insert(goalId) stamps cost_event.goal_id AND buckets the rollup by goal', async () => {
  const { PostgresCostLedgerRepository } = await import('../src/modules/cost/infrastructure/PostgresCostLedgerRepository');
  const repo = new PostgresCostLedgerRepository(db, logger);
  await db.runInWorkspace({ workspaceId: ws }, async () => {
    const r = await repo.insert({
      eventId: crypto.randomUUID(), ts: new Date('2026-06-06T10:00:00.000Z'), workspaceId: ws, agentId,
      engine: 'claude', model: MODEL, mode: 'local',
      tokensInput: 10, tokensOutput: 5, tokensReasoning: 0, tokensCacheRead: 0, tokensCacheWrite: 0,
      costUsd: 0.5, priced: true, goalId,
    });
    assert.equal(r.inserted, true);
  });
  const ev = (await su.query(`SELECT goal_id FROM workspace.cost_event WHERE model = $1`, [MODEL])).rows;
  assert.equal(ev.length, 1);
  assert.equal(ev[0].goal_id, goalId, 'cost_event stamped');
  const roll = (await su.query(`SELECT goal_id, cost_usd FROM workspace.cost_rollup WHERE model = $1`, [MODEL])).rows;
  assert.equal(roll.length, 1);
  assert.equal(roll[0].goal_id, goalId, 'rollup bucketed by goal');
});

test('knowledge: WriteKnowledgeUseCase(goalId) stamps knowledge_item.goal_id', async () => {
  const { PostgresKnowledgeRepository } = await import('../src/modules/knowledge/infrastructure/PostgresKnowledgeRepository');
  const { WriteKnowledgeUseCase } = await import('../src/modules/knowledge/application/WriteKnowledgeUseCase');
  const repo = new PostgresKnowledgeRepository(db, logger);
  // Stub embedder/vault: a null embedding takes the FTS-only insert path (no dedup leg) — the
  // stamp under test is SQL-level, independent of the vector legs.
  const useCase = new WriteKnowledgeUseCase(repo, { embedItem: async () => null, embedQuery: async () => null } as never, { getSecret: async () => null });
  const item = await db.runInWorkspace({ workspaceId: ws }, async () =>
    useCase.execute(ws, null, { type: 'learning', body: `goal-stamped learning ${MODEL}`, tags: [TAG], scope: 'workspace', goalId }),
  );
  const row = (await su.query(`SELECT goal_id FROM workspace.knowledge_item WHERE id = $1`, [item.id])).rows[0];
  assert.equal(row.goal_id, goalId, 'knowledge_item stamped');
});

test('approvals: create(goalId) stamps action_approval.goal_id', async () => {
  const { ActionApprovalRepository } = await import('../src/modules/approvals/ActionApprovalRepository');
  const repo = new ActionApprovalRepository(db);
  const record = await db.runInWorkspace({ workspaceId: ws }, async () =>
    repo.create({
      workspaceId: ws, requesterId: agentId,
      action: { kind: 'adhoc', summary: `goal-stamped approval ${MODEL}` },
      riskCategory: 'outbound', gateLevel: 'approval',
      evidence: { summary: `goal-stamped approval ${MODEL}` },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      goalId,
    }),
  );
  approvalId = record.id;
  const row = (await su.query(`SELECT goal_id FROM workspace.action_approval WHERE id = $1`, [approvalId])).rows[0];
  assert.equal(row.goal_id, goalId, 'action_approval stamped');
});

test('workflows: createRun(goalId) stamps workflow_run.goal_id (and the row maps it back)', async () => {
  const { PostgresWorkflowRepository } = await import('../src/modules/workflows/infrastructure/PostgresWorkflowRepository');
  const repo = new PostgresWorkflowRepository(db, logger);
  const { run } = await repo.createRun({
    workspaceId: ws, workflowId, version: 1, triggerSource: `test:${MODEL}`, goalId,
  });
  runId = run.id;
  assert.equal(run.goalId, goalId, 'mapRunRow surfaces goalId');
  const row = (await su.query(`SELECT goal_id FROM workspace.workflow_run WHERE id = $1`, [runId])).rows[0];
  assert.equal(row.goal_id, goalId, 'workflow_run stamped');
});

test('THE READ: the Goal HUB rollup aggregates every stamped axis nonzero', async () => {
  // Board read-model axis — seeded directly: the projector's task.goalId → goal_id mapping
  // pre-existed (BoardTaskProjector); the KV producer (NDB-1) is covered by the asTools contract.
  const { insertTaskRecord } = await import('./helpers/task-records');
  for (const [i, tid] of boardTaskIds.entries()) {
    await insertTaskRecord(su, { workspaceId: ws, taskId: tid, channelId: 'global', goalId, title: `task ${i} ${MODEL}`, state: i === 0 ? 'done' : 'open' });
  }
  const { PostgresGoalRepository } = await import('../src/modules/goals/infrastructure/PostgresGoalRepository');
  const repo = new PostgresGoalRepository(db, logger);
  const rollups = await db.runInWorkspace({ workspaceId: ws }, async () => repo.rollups());
  const mine = rollups.find((r: { goalId: string }) => r.goalId === goalId);
  assert.ok(mine, 'rollup row exists for the goal');
  assert.equal(mine.costUsdCents, 50, 'cost axis lit (0.5 USD = 50 cents)');
  assert.equal(mine.learnings, 1, 'learnings axis lit');
  assert.equal(mine.approvals, 1, 'approvals axis lit');
  assert.equal(mine.workflowRuns, 1, 'runs axis lit');
  assert.equal(mine.tasksTotal, 2, 'tasks axis lit');
  assert.equal(mine.tasksDone, 1, 'completion axis lit');
});
