#!/usr/bin/env tsx
// Goals on the RECORDS plane — the storage-contract gate (RECORDS-NOTION-GRADE-SPEC §6.7, mig 255).
//
// Goals are records now (one workspace.record row, object_type='goal'); workspace.goal is GONE.
// Proves the load-bearing properties of the new spine on real PG:
//   1. RLS — goal records isolate by workspace under the APP role (FORCE RLS on workspace.record);
//      an unbound workspace context is fail-closed (zero rows).
//   2. FK CONTRACT — the goal_id columns on the four work tables now reference workspace.record
//      ON DELETE SET NULL (deleting a goal UNLINKS the work/cost/knowledge it organized but NEVER
//      deletes it); goal_metric_reading references workspace.record ON DELETE CASCADE.
//   3. NO PARENT CASCADE — the hierarchy is the parent_goal_id JSONB key (no FK): deleting a parent
//      leaves the child row in place (the clean-cut behavior change vs the old table's CASCADE).
//
// Env: SUPERUSER_DATABASE_URL (seed) + DATABASE_URL / GOAL_TEST_APP_URL (the RLS-subject app role).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-spine

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';
import { insertGoalRecord } from './helpers/goal-records';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APP = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

const su = new pg.Client({ connectionString: SUPER });
const app = new pg.Client({ connectionString: APP });

const gA = crypto.randomUUID(), gChildA = crypto.randomUUID(), gB = crypto.randomUUID();
const ceEvent = crypto.randomUUID();
let wsA = '', wsB = '';

before(async () => {
  await su.connect();
  await app.connect();
  // Self-seed two workspaces — CI's db-isolation job seeds NO workspaces (the
  // pattern every other PG gate follows: self-seed or skip). Reuse existing
  // rows when a dev DB has them; create owned fixtures otherwise. The GUC
  // dance mirrors fleet-lifecycle/oracle-backfill (the seed_oracle_quota
  // AFTER INSERT trigger is SECURITY DEFINER as the non-bypassrls app role
  // under D50, so the FORCE-RLS insert policy needs app.current_workspace).
  let ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) {
    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('goal-spine-owner@test.local', 'Goal Spine Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
    )).rows[0];
    for (let i = ws.length; i < 2; i++) {
      const id = crypto.randomUUID();
      await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
      await su.query(
        `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
        [id, `goal-spine-${i}`, owner.id],
      );
    }
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  }
  wsA = ws[0].id; wsB = ws[1].id;

  await su.query(`DELETE FROM workspace.cost_event WHERE event_id = $1`, [ceEvent]);
  await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [[gA, gChildA, gB]]);

  await insertGoalRecord(su, { id: gA, workspaceId: wsA, title: 'goal-A' });
  await insertGoalRecord(su, { id: gChildA, workspaceId: wsA, parentGoalId: gA, title: 'goal-A-sub' });
  await insertGoalRecord(su, { id: gB, workspaceId: wsB, title: 'goal-B' });
});

after(async () => {
  await su.query(`DELETE FROM workspace.cost_event WHERE event_id = $1`, [ceEvent]);
  await su.query(`DELETE FROM workspace.record WHERE id = ANY($1)`, [[gA, gChildA, gB]]);
  await su.end();
  await app.end();
});

test('the old workspace.goal table is GONE (clean cut, no dual store)', async () => {
  const r = await su.query(`SELECT to_regclass('workspace.goal') AS t`);
  assert.equal(r.rows[0].t, null, 'workspace.goal must not exist after the cutover');
});

test('RLS — the app role sees only the active workspace’s goal records; unbound is fail-closed', async () => {
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const visible = (await app.query(`SELECT id FROM workspace.record WHERE object_type = 'goal' AND id = ANY($1)`, [[gA, gB]])).rows.map((r: any) => r.id);
  assert.ok(visible.includes(gA), 'wsA goal visible under wsA context');
  assert.ok(!visible.includes(gB), 'wsB goal must NOT be visible under wsA context');

  await app.query(`SELECT set_config('app.current_workspace', '', false)`);
  const n = (await app.query(`SELECT count(*)::int AS n FROM workspace.record WHERE object_type = 'goal' AND id = ANY($1)`, [[gA, gB]])).rows[0].n;
  assert.equal(n, 0, 'no workspace bound ⇒ fail-closed (zero rows)');
});

test('every goal_id FK references workspace.record — SET NULL for work tables, CASCADE for readings', async () => {
  const r = await su.query<{ tbl: string; confdeltype: string }>(`
    SELECT c.conrelid::regclass::text AS tbl, c.confdeltype
    FROM pg_constraint c
    WHERE c.confrelid = 'workspace.record'::regclass AND c.contype = 'f'
      AND c.conname LIKE '%goal_id_fkey'`);
  const byTbl = Object.fromEntries(r.rows.map((x) => [x.tbl, x.confdeltype]));
  for (const t of ['workspace.workflow_run', 'workspace.action_approval', 'workspace.cost_event', 'workspace.knowledge_item']) {
    assert.equal(byTbl[t], 'n', `${t}.goal_id must reference workspace.record ON DELETE SET NULL (confdeltype 'n')`);
  }
  assert.equal(byTbl['workspace.goal_metric_reading'], 'c', 'goal_metric_reading.goal_id must reference workspace.record ON DELETE CASCADE');
});

test('deleting a goal record SET NULLs work links (the cost row SURVIVES); the child goal stays', async () => {
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  // Link a real cost_event to goal-A.
  await su.query(
    `INSERT INTO workspace.cost_event (event_id, workspace_id, agent_id, engine, model, mode, goal_id)
     VALUES ($1, $2, $3, 'claude', 'x', 'local', $4)`,
    [ceEvent, wsA, crypto.randomUUID(), gA],
  );

  await su.query(`DELETE FROM workspace.record WHERE id = $1`, [gA]);

  // SOFT-FK semantics: the cost row is untouched except its link is nulled.
  const ce = (await su.query(`SELECT goal_id FROM workspace.cost_event WHERE event_id = $1`, [ceEvent])).rows;
  assert.equal(ce.length, 1, 'the cost_event row must SURVIVE the goal delete');
  assert.equal(ce[0].goal_id, null, 'its goal_id is SET NULL, not cascaded away');

  // The hierarchy is a JSONB key (no FK) — the child does NOT cascade; it survives in place.
  const child = (await su.query(`SELECT count(*)::int AS n FROM workspace.record WHERE id = $1`, [gChildA])).rows[0].n;
  assert.equal(child, 1, 'the sub-goal record survives its parent’s delete (no parent FK on records)');
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
});
