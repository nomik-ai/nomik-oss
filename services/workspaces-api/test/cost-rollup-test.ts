#!/usr/bin/env tsx
// next-UX P3 — cost_rollup migration contract (mig 209). Proves on real PG:
//   1. RLS — workspace.cost_rollup isolates by workspace under the app role; unbound is fail-closed.
//   2. INCREMENTAL UPSERT SHAPE — the recordEvent upsert (ON CONFLICT … DO UPDATE cost += EXCLUDED)
//      accumulates in place, and the UNIQUE NULLS NOT DISTINCT key dedups the NULL-goal bucket too
//      (a PK couldn't — goal_id is nullable). This is the bucket the dashboard reads.
//
// Env: SUPERUSER_DATABASE_URL (seed) + GOAL_TEST_APP_URL / DATABASE_URL (app role, RLS-subject).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:cost-rollup

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APP = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

const su = new pg.Client({ connectionString: SUPER });
const app = new pg.Client({ connectionString: APP });

const model = `test-rollup-${crypto.randomUUID()}`; // unique marker → clean teardown
const agentId = crypto.randomUUID();
const goalId = crypto.randomUUID();
const DAY = '2026-06-06';
let wsA = '', wsB = '';

// The exact incremental-upsert recordEvent will run (guarded by insert.inserted in app code).
async function upsert(ws: string, goal: string | null, costUsd: number) {
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
  await su.query(
    `INSERT INTO workspace.cost_rollup (workspace_id, bucket_day, agent_id, model, goal_id, cost_usd, tokens_in, tokens_out, turn_count)
     VALUES ($1, $2, $3, $4, $5, $6, 10, 5, 1)
     ON CONFLICT ON CONSTRAINT uq_cost_rollup_bucket DO UPDATE SET
       cost_usd = cost_rollup.cost_usd + EXCLUDED.cost_usd,
       tokens_in = cost_rollup.tokens_in + EXCLUDED.tokens_in,
       turn_count = cost_rollup.turn_count + 1,
       updated_at = now()`,
    [ws, DAY, agentId, model, goal, costUsd],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
}

before(async () => {
  await su.connect();
  await app.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('cost-rollup test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;
  await su.query(`DELETE FROM workspace.cost_rollup WHERE model = $1`, [model]);
});

after(async () => {
  await su.query(`DELETE FROM workspace.cost_rollup WHERE model = $1`, [model]);
  await su.end();
  await app.end();
});

test('incremental upsert accumulates in place — non-null goal bucket', async () => {
  await upsert(wsA, goalId, 1.5);
  await upsert(wsA, goalId, 0.75); // same bucket → accumulate
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const r = (await app.query(`SELECT cost_usd, turn_count, tokens_in FROM workspace.cost_rollup WHERE model = $1 AND goal_id = $2`, [model, goalId])).rows;
  assert.equal(r.length, 1, 'one row for the bucket');
  assert.equal(Number(r[0].cost_usd), 2.25, 'cost accumulated');
  assert.equal(Number(r[0].turn_count), 2, 'two turns');
  assert.equal(Number(r[0].tokens_in), 20, 'tokens accumulated');
});

test('UNIQUE NULLS NOT DISTINCT — the unattributed (NULL goal) bucket also dedups + accumulates', async () => {
  await upsert(wsA, null, 1.0);
  await upsert(wsA, null, 2.0);
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const r = (await app.query(`SELECT cost_usd FROM workspace.cost_rollup WHERE model = $1 AND goal_id IS NULL`, [model])).rows;
  assert.equal(r.length, 1, 'a single NULL-goal bucket (PK could not do this)');
  assert.equal(Number(r[0].cost_usd), 3.0, 'NULL-goal cost accumulated');
});

test('RLS — the app role sees only the active workspace’s rollup; unbound is fail-closed', async () => {
  await upsert(wsB, goalId, 9.0);
  await app.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsA]);
  const inA = (await app.query(`SELECT count(*)::int AS n FROM workspace.cost_rollup WHERE model = $1`, [model])).rows[0].n;
  assert.equal(inA, 2, 'wsA sees its 2 buckets (goal + null), not wsB’s');

  await app.query(`SELECT set_config('app.current_workspace', '', false)`);
  const none = (await app.query(`SELECT count(*)::int AS n FROM workspace.cost_rollup WHERE model = $1`, [model])).rows[0].n;
  assert.equal(none, 0, 'no workspace bound ⇒ fail-closed');
});
