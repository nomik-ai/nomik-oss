#!/usr/bin/env tsx
// next-UX P3 — the INCREMENTAL cost_rollup upsert in PostgresCostLedgerRepository.insert(), on real
// PG. insert() now writes cost_event + accumulates cost_rollup in ONE atomic CTE statement. Proves
// the billing-critical guarantees:
//   1. ACCUMULATE — a fresh insert adds to the (workspace, day, agent, model, goal) bucket.
//   2. REDELIVERY-SAFE — re-inserting the same event_id dedups (inserted:false) and does NOT add to
//      the rollup (the `roll` CTE only fires when `ins` produced a row).
//   3. CONSISTENT — the rollup bucket stays exactly equal to SUM(cost_event) for that bucket.
//
// Env: SUPERUSER_DATABASE_URL (cleanup) + GOAL_TEST_APP_URL / DATABASE_URL (app role; insert() runs
// under runInWorkspace). Run: pnpm --filter @agentworkspace/workspaces-api run test:cost-rollup-upsert

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const model = `costtest-${crypto.randomUUID()}`; // unique marker → clean teardown of both tables
const agentId = crypto.randomUUID();
const evA = crypto.randomUUID(); // reused for the redelivery (same event_id) case
const evB = crypto.randomUUID();
let wsA = '';
let db: any, repo: any;

// ts varies per distinct event so the natural-key (agent_id, session, ts, thread) doesn't dedup two
// real events — but all share the same DAY so they roll up into one bucket.
const input = (eventId: string, costUsd: number, ts: string) => ({
  eventId, ts: new Date(ts), workspaceId: wsA, agentId,
  engine: 'claude', model, mode: 'local',
  tokensInput: 100, tokensOutput: 50, tokensReasoning: 0, tokensCacheRead: 80, tokensCacheWrite: 20,
  costUsd, priced: true,
});

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 1`)).rows;
  if (ws.length < 1) throw new Error('cost-rollup-upsert test needs a seeded workspace');
  wsA = ws[0].id;
  await su.query(`DELETE FROM workspace.cost_event WHERE model = $1`, [model]);
  await su.query(`DELETE FROM workspace.cost_rollup WHERE model = $1`, [model]);
  const { Database } = await import('@nomik/platform');
  const { PostgresCostLedgerRepository } = await import('../src/modules/cost/infrastructure/PostgresCostLedgerRepository');
  db = new Database(undefined, logger);
  repo = new PostgresCostLedgerRepository(db, logger);
});

after(async () => {
  await su.query(`DELETE FROM workspace.cost_event WHERE model = $1`, [model]);
  await su.query(`DELETE FROM workspace.cost_rollup WHERE model = $1`, [model]);
  await db.close();
  await su.end();
});

test('insert accumulates the rollup; redelivery dedups + does NOT double-count; rollup == ledger', async () => {
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const r1 = await repo.insert(input(evA, 1.5, '2026-06-06T10:00:00.000Z'));
    assert.equal(r1.inserted, true, 'fresh insert');

    const dup = await repo.insert(input(evA, 1.5, '2026-06-06T10:00:00.000Z')); // SAME event_id → redelivery
    assert.equal(dup.inserted, false, 'redelivery deduped by event_id');

    const r2 = await repo.insert(input(evB, 0.75, '2026-06-06T11:00:00.000Z')); // distinct event, same day/bucket
    assert.equal(r2.inserted, true);
  });

  // The rollup bucket: cost = 1.5 + 0.75 = 2.25 (the redelivery added NOTHING), turn_count = 2.
  const roll = (await su.query(
    `SELECT cost_usd, turn_count, tokens_in, tokens_cache_read, tokens_cache_write
       FROM workspace.cost_rollup WHERE model = $1 AND goal_id IS NULL`,
    [model],
  )).rows;
  assert.equal(roll.length, 1, 'one bucket');
  assert.equal(Number(roll[0].cost_usd), 2.25, 'redelivery did NOT double-count');
  assert.equal(Number(roll[0].turn_count), 2, 'two real events');
  assert.equal(Number(roll[0].tokens_in), 200, 'tokens accumulated (2×100)');
  // mig 237 — cache tokens accumulate alongside (the redelivery added nothing here either).
  assert.equal(Number(roll[0].tokens_cache_read), 160, 'cache reads accumulated (2×80)');
  assert.equal(Number(roll[0].tokens_cache_write), 40, 'cache writes accumulated (2×20)');

  // Consistency: the rollup equals the ledger for this bucket.
  const ledger = (await su.query(
    `SELECT COALESCE(SUM(cost_usd),0) AS s, COUNT(*) AS n FROM workspace.cost_event WHERE model = $1`,
    [model],
  )).rows[0];
  assert.equal(Number(roll[0].cost_usd), Number(ledger.s), 'rollup cost == ledger SUM');
  assert.equal(Number(roll[0].turn_count), Number(ledger.n), 'rollup turns == ledger rows (no drift)');
});
