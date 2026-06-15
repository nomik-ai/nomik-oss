#!/usr/bin/env tsx
// next-UX gaps/12 A2 — the activation funnel (PRODUCT-ONBOARDING.md §5), on real PG.
//
// Proves the five signals flip exactly when their ground-truth tables say so:
//   1. fresh workspace → all five unreached (and workspaceCreatedAt present)
//   2. each fixture row flips its OWN signal: non-Oracle agent → squadStaffed;
//      goal → firstGoal; done board task → firstValue; binding → connectorBound;
//      a NEW session family inside the 24h window → returnedWithin24h
//   3. discrimination: an ORACLE agent does NOT staff the squad; a session in the
//      SIGNUP family (pre-creation) does NOT count as a return
//   4. unknown workspace → null (the controller's 404 signal)
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:onboarding-funnel

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';
import { Database } from '@nomik/platform';
import { PostgresActivationFunnelRepository } from '../src/infrastructure/repositories/PostgresActivationFunnelRepository';

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;

const state: { ready: boolean; reason?: string; su?: pg.Client; db?: Database; ws?: string; owner?: string } = { ready: false };

before(async () => {
  const su = new pg.Client({ connectionString: SUPER });
  try {
    await su.connect();
    // A THROWAWAY owner — a real (seeded) user carries live sessions, and any login of
    // theirs inside the window would honestly read as a "return" and break fixture isolation.
    const owner = crypto.randomUUID();
    await su.query(
      `INSERT INTO auth.users (id, email, display_name) VALUES ($1, $2, 'Funnel Test Owner')`,
      [owner, `funnel-test-${owner.slice(0, 8)}@test.invalid`],
    );
    const ws = crypto.randomUUID();
    // Created 2h ago — leaves the 24h return window open for fixtures placed "1h ago".
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id, created_at) VALUES ($1, $2, $3, now() - interval '2 hours')`,
      [ws, `funnel-test-${ws.slice(0, 8)}`, owner],
    );
    state.su = su;
    state.db = new Database(undefined, logger);
    state.ws = ws;
    state.owner = owner;
    state.ready = true;
  } catch (e: unknown) {
    state.reason = `setup failed: ${e instanceof Error ? e.message : String(e)}`;
    try { await su.end(); } catch { /* best-effort */ }
  }
});

after(async () => {
  if (state.ws && state.su) {
    // Fixture teardown — children first, then the workspace row.
    for (const sql of [
      `DELETE FROM agent.agents WHERE workspace_id = $1`,
      `DELETE FROM workspace.record WHERE workspace_id = $1 AND object_type = 'goal'`,
      `DELETE FROM workspace.record WHERE workspace_id = $1 AND object_type = 'task'`,
      `DELETE FROM workspace.connector_binding WHERE workspace_id = $1`,
      `DELETE FROM workspace.workspaces WHERE id = $1`,
    ]) await state.su.query(sql, [state.ws]).catch(() => undefined);
    await state.su.query(`DELETE FROM auth.sessions WHERE token_hash LIKE 'funnel-test-%'`).catch(() => undefined);
    if (state.owner) {
      await state.su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [state.owner]).catch(() => undefined);
      await state.su.query(`DELETE FROM auth.users WHERE id = $1`, [state.owner]).catch(() => undefined);
    }
  }
  await state.db?.close();
  await state.su?.end();
});

function snapshot() {
  const repo = new PostgresActivationFunnelRepository(state.db!);
  return state.db!.runInWorkspace({ workspaceId: state.ws! }, () => repo.snapshot(state.ws!));
}

test('fresh workspace: all five signals unreached, created-at present', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const f = await snapshot();
  assert.ok(f, 'snapshot exists');
  assert.ok(f!.workspaceCreatedAt, 'workspaceCreatedAt present');
  for (const [name, s] of Object.entries(f!.signals)) {
    assert.equal(s.reached, false, `${name} starts unreached`);
    assert.equal(s.at, null, `${name} has no timestamp yet`);
  }
});

test('each fixture flips its own signal — with the oracle/signup-family discriminations', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const su = state.su!;
  const ws = state.ws!;

  // Discrimination first: an ORACLE does NOT staff the squad…
  await su.query(`INSERT INTO agent.agents (id, workspace_id, name, owner_id, kind) VALUES ($1, $2, 'Nomik', $3, 'oracle')`, [crypto.randomUUID(), ws, state.owner]);
  // …and a session in the SIGNUP family (created before the workspace) is not a return.
  const signupFamily = crypto.randomUUID();
  await su.query(
    `INSERT INTO auth.sessions (user_id, token_hash, refresh_token_hash, expires_at, family_id, client_id, created_at)
     VALUES ($1, 'funnel-test-signup', 'funnel-test-signup-r', now() + interval '1 day', $2, 'web_bff', (now() - interval '3 hours') AT TIME ZONE 'UTC')`,
    [state.owner, signupFamily],
  );
  let f = (await snapshot())!;
  assert.equal(f.signals.squadStaffed.reached, false, 'the Oracle alone is not a staffed squad');
  assert.equal(f.signals.returnedWithin24h.reached, false, 'the signup-era session family is not a return');

  // Now the real signals, one fixture each.
  await su.query(`INSERT INTO agent.agents (id, workspace_id, name, owner_id, kind) VALUES ($1, $2, 'Backend Eng', $3, 'specialist')`, [crypto.randomUUID(), ws, state.owner]);
  await (await import('./helpers/goal-records')).insertGoalRecord(su, { workspaceId: ws, title: 'ship the funnel' });
  await (await import('./helpers/task-records')).insertTaskRecord(su, {
    workspaceId: ws, taskId: `funnel-test-${crypto.randomUUID().slice(0, 8)}`, channelId: 'general',
    title: 'first shipped thing', state: 'done', taskUpdatedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
  });
  // created_by_principal_id FKs identity.principals (the goal-stamping lesson) — mint a
  // throwaway principal for the throwaway owner; the funnel only reads workspace_id +
  // created_at off this row. (Cleaned up by the owner-cascade/teardown below.)
  const principal = crypto.randomUUID();
  await su.query(
    `INSERT INTO identity.principals (id, type, user_id, display_name) VALUES ($1, 'human', $2, 'Funnel Test Owner')`,
    [principal, state.owner],
  );
  await su.query(
    `INSERT INTO workspace.connector_binding (id, workspace_id, kind, status, created_by_principal_id, auth_mode)
     VALUES ($1, $2, 'stripe', 'active', $3, 'api_key')`,
    [crypto.randomUUID(), ws, principal],
  );
  // A NEW family 1h after creation (created_at - 2h + 1h = 1h ago) = a genuine return.
  await su.query(
    `INSERT INTO auth.sessions (user_id, token_hash, refresh_token_hash, expires_at, family_id, client_id, created_at)
     VALUES ($1, 'funnel-test-return', 'funnel-test-return-r', now() + interval '1 day', $2, 'web_bff', (now() - interval '1 hour') AT TIME ZONE 'UTC')`,
    [state.owner, crypto.randomUUID()],
  );

  f = (await snapshot())!;
  for (const [name, s] of Object.entries(f.signals)) {
    assert.equal(s.reached, true, `${name} reached`);
    assert.ok(s.at, `${name} carries the first-fired timestamp`);
  }
  // firstValue picked the earlier of done-task vs approval — only the task exists, so its clock wins.
  assert.ok(Math.abs(new Date(f.signals.firstValue.at!).getTime() - (Date.now() - 30 * 60_000)) < 60_000,
    'firstValue rides the done-task timestamp');
});

test('unknown workspace → null (controller 404 signal)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresActivationFunnelRepository(state.db!);
  const missing = crypto.randomUUID();
  const f = await state.db!.runInWorkspace({ workspaceId: missing }, () => repo.snapshot(missing));
  assert.equal(f, null);
});
