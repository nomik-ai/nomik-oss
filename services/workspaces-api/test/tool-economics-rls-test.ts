#!/usr/bin/env tsx
// TOOL-ECONOMICS Phase 1 — cross-tenant RLS isolation CI gate for the two new analytics
// tables (workspace.tool_event, workspace.llm_call_event).
//
// Spec: docs/specs/TOOL-ECONOMICS.md §9 test:tool-economics-rls + §11 threat #6.
//
// Proves that ENABLE + FORCE RLS on both new tables enforce app.current_workspace —
// i.e. a session bound to workspace B can never read/insert/update/delete a row
// belonging to workspace A, even though they sit in the same schema. Mirrors the
// existing workflows-rls-test pattern.
//
// D50 lock: `agentworkspace_app` is NOSUPERUSER NOBYPASSRLS. The test exercises via
// this role to prove the policy fires at the SQL layer (not just at the worker app's
// trust boundary). A direct SUPERUSER connection would bypass RLS and silently miss
// the regression.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:tool-economics-rls

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace_app';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_USER = 'agentworkspace';
const SUPER_PASSWORD = process.env.SUPERUSER_PASSWORD || 'postgres';

const APP_URL =
  process.env.WORKSPACES_TEST_DB_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

function uuidFromLabel(label: string): string {
  const h = crypto.createHash('sha256').update(`tool-econ-rls-${label}`).digest();
  // Build a v4-shaped UUID — predictable IDs let the test be idempotent across reruns.
  return [
    h.toString('hex').slice(0, 8),
    h.toString('hex').slice(8, 12),
    '4' + h.toString('hex').slice(13, 16),
    ((parseInt(h.toString('hex').slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.toString('hex').slice(18, 20),
    h.toString('hex').slice(20, 32),
  ].join('-');
}

// Test workspace IDs — discovered at preflight from existing workspaces in the DB.
// Reusing real workspaces avoids the workspace.workspaces.owner_id FK to auth.users
// (which we can't seed without violating identity invariants).
let wsA = '';
let wsB = '';
const agentA = uuidFromLabel('agent-a');
const agentB = uuidFromLabel('agent-b');
const runA = uuidFromLabel('run-a');
const runB = uuidFromLabel('run-b');
const toolEventA = uuidFromLabel('tool-event-a');
const toolEventB = uuidFromLabel('tool-event-b');
const llmCallA = uuidFromLabel('llm-call-a');
const llmCallB = uuidFromLabel('llm-call-b');

const state = { ready: false, reason: '' };

before(async () => {
  // Preflight against superuser to seed workspaces (bypass RLS for seeding only).
  const sup = new pg.Client({ connectionString: SUPER_URL });
  try {
    await sup.connect();
  } catch (err) {
    state.reason = `cannot connect as superuser: ${(err as Error).message}`;
    return;
  }

  try {
    // Discover 2 existing workspaces — RLS is workspace_id-keyed; we just need two
    // distinct workspace_ids. Avoids the workspace.workspaces.owner_id FK to auth.users.
    const wsRows = await sup.query<{ id: string }>(
      `SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 2`
    );
    if (wsRows.rowCount! < 2) {
      state.reason = `need ≥2 workspaces in DB; found ${wsRows.rowCount}. Run seed-qa to create some.`;
      return;
    }
    wsA = wsRows.rows[0].id;
    wsB = wsRows.rows[1].id;

    // Seed one tool_event + one llm_call_event row per workspace via superuser
    // (RLS doesn't fire on session_user='agentworkspace' because the role bypasses
    // policies WHEN it has SUPERUSER, but with FORCE RLS even SUPERUSER must bind
    // app.current_workspace — set it explicitly per row).
    for (const [ws, agent, run, te, llm] of [
      [wsA, agentA, runA, toolEventA, llmCallA],
      [wsB, agentB, runB, toolEventB, llmCallB],
    ] as const) {
      await sup.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
      await sup.query(
        `INSERT INTO workspace.tool_event (
           event_id, workspace_id, agent_id, run_id, turn_seq, tool_seq,
           tool_name, tool_class, tool_source, mcp_server_name,
           readonly_hint, destructive_hint, idempotent_hint, openworld_hint,
           exec_ms, ok, input_bytes, output_bytes, structured,
           engine, model, mode
         ) VALUES (
           $1, $2, $3, $4, 0, 0,
           'test_tool', 'read', 'squad', 'mcp-agent-server',
           true, false, true, false,
           10, true, 100, 200, false,
           'claude', 'claude-sonnet-4-6', 'managed'
         )
         ON CONFLICT (event_id) DO NOTHING`,
        [te, ws, agent, run]
      );
      await sup.query(
        `INSERT INTO workspace.llm_call_event (
           event_id, workspace_id, agent_id, run_id, turn_seq, call_seq, iter,
           engine, provider, model, endpoint, mode,
           request_bytes, response_bytes, streamed,
           thinking_enabled,
           tokens_input, tokens_output, tokens_reasoning,
           tokens_cache_read, tokens_cache_write, tokens_total,
           latency_ms, http_status,
           retried, retry_is_inferred, cost_usd, interrupted
         ) VALUES (
           $1, $2, $3, $4, 0, 0, 0,
           'claude', 'anthropic', 'claude-sonnet-4-6', 'messages', 'managed',
           1000, 500, false,
           false,
           100, 50, 0,
           0, 0, 150,
           1500, 200,
           false, false, 0.01, false
         )
         ON CONFLICT (event_id) DO NOTHING`,
        [llm, ws, agent, run]
      );
    }
    state.ready = true;
  } catch (err) {
    state.reason = `seed failed: ${(err as Error).message}`;
  } finally {
    await sup.end();
  }
});

after(async () => {
  if (!state.ready) return;
  const sup = new pg.Client({ connectionString: SUPER_URL });
  await sup.connect();
  try {
    // Clean up our seeded rows (best-effort; ON CONFLICT keeps reruns idempotent anyway).
    for (const ws of [wsA, wsB]) {
      await sup.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
      await sup.query(`DELETE FROM workspace.tool_event WHERE workspace_id=$1`, [ws]);
      await sup.query(`DELETE FROM workspace.llm_call_event WHERE workspace_id=$1`, [ws]);
    }
  } finally {
    await sup.end();
  }
});

test('tool_event: a session bound to workspace B cannot SELECT rows from workspace A', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsB]);
    const r = await c.query(
      `SELECT id FROM workspace.tool_event WHERE workspace_id = $1`,
      [wsA]
    );
    assert.equal(r.rowCount, 0, 'workspace B must not see workspace A tool_event rows');

    // Sanity: bound to B should see its own row.
    const own = await c.query(
      `SELECT id FROM workspace.tool_event WHERE workspace_id = $1`,
      [wsB]
    );
    assert.equal(own.rowCount, 1, 'workspace B should see its own tool_event row');
  } finally {
    await c.end();
  }
});

test('llm_call_event: a session bound to workspace B cannot SELECT rows from workspace A', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsB]);
    const r = await c.query(
      `SELECT id FROM workspace.llm_call_event WHERE workspace_id = $1`,
      [wsA]
    );
    assert.equal(r.rowCount, 0, 'workspace B must not see workspace A llm_call_event rows');

    const own = await c.query(
      `SELECT id FROM workspace.llm_call_event WHERE workspace_id = $1`,
      [wsB]
    );
    assert.equal(own.rowCount, 1, 'workspace B should see its own llm_call_event row');
  } finally {
    await c.end();
  }
});

test('tool_event: INSERT with workspace_id ≠ the bound session is blocked by WITH CHECK', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsB]);
    const evilEventId = uuidFromLabel('evil-tool-event');
    await assert.rejects(
      () => c.query(
        `INSERT INTO workspace.tool_event (
           event_id, workspace_id, agent_id, run_id, turn_seq, tool_seq,
           tool_name, tool_class, tool_source, mcp_server_name,
           readonly_hint, destructive_hint, idempotent_hint, openworld_hint,
           exec_ms, ok, input_bytes, output_bytes, structured,
           engine, model, mode
         ) VALUES (
           $1, $2, $3, $4, 0, 0,
           'evil_tool', 'read', 'squad', 'mcp-agent-server',
           true, false, true, false,
           10, true, 100, 200, false,
           'claude', 'claude-sonnet-4-6', 'managed'
         )`,
        [evilEventId, wsA /* TRYING TO INSERT INTO A FROM B */, agentA, runA]
      ),
      (err: Error) => /row.level security|new row violates|policy/i.test(err.message)
    );
  } finally {
    await c.end();
  }
});

test('llm_call_event: INSERT with workspace_id ≠ the bound session is blocked by WITH CHECK', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsB]);
    const evilEventId = uuidFromLabel('evil-llm-call');
    await assert.rejects(
      () => c.query(
        `INSERT INTO workspace.llm_call_event (
           event_id, workspace_id, agent_id, run_id, turn_seq, call_seq, iter,
           engine, provider, model, endpoint, mode,
           request_bytes, response_bytes, streamed,
           thinking_enabled,
           tokens_input, tokens_output, tokens_reasoning,
           tokens_cache_read, tokens_cache_write, tokens_total,
           latency_ms, http_status,
           retried, retry_is_inferred, cost_usd, interrupted
         ) VALUES (
           $1, $2, $3, $4, 0, 0, 0,
           'claude', 'anthropic', 'x', 'messages', 'managed',
           1, 1, false,
           false,
           0, 0, 0, 0, 0, 0,
           1, 200,
           false, false, 0, false
         )`,
        [evilEventId, wsA /* CROSS-TENANT INSERT */, agentA, runA]
      ),
      (err: Error) => /row.level security|new row violates|policy/i.test(err.message)
    );
  } finally {
    await c.end();
  }
});

test('tool_event: a session with NO workspace context bound returns 0 rows', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    // Do NOT bind any workspace — RLS predicate is workspace_id::text = '' (current_setting
    // with missing_ok returns empty string), so no row should match.
    const r = await c.query(`SELECT id FROM workspace.tool_event WHERE workspace_id IN ($1, $2)`, [wsA, wsB]);
    assert.equal(r.rowCount, 0, 'no-context session must see zero tool_event rows');
  } finally {
    await c.end();
  }
});

test('llm_call_event: a session with NO workspace context bound returns 0 rows', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'preflight not ready');
  const c = new pg.Client({ connectionString: APP_URL });
  await c.connect();
  try {
    const r = await c.query(`SELECT id FROM workspace.llm_call_event WHERE workspace_id IN ($1, $2)`, [wsA, wsB]);
    assert.equal(r.rowCount, 0, 'no-context session must see zero llm_call_event rows');
  } finally {
    await c.end();
  }
});
