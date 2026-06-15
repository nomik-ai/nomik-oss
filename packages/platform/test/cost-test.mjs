#!/usr/bin/env node
// WS3 step 1 acceptance — proves the cost_event ledger + repo + the worker→
// consumer wire shape:
//
//   1. Migrations 060/061 created the tables with FORCE RLS + isolation policies.
//   2. CostModule.recordEvent (the consumer funnel) validates the wire shape
//      against @nomik/platform/events CostRecordedSchema, maps camelCase →
//      snake_case, inserts under the workspace's RLS context.
//   3. event_id dedupe — replaying the same wire event is a no-op.
//   4. Natural-key dedupe — distinct event_ids with same (agent, session, ts,
//      thread) is also a no-op (worker-bug safety belt per spec §8).
//   5. sumWindow rollup returns SUM(cost_usd) for the workspace under its context.
//   6. FORCE RLS: rls_tester scoped to WS_B cannot SELECT WS_A's rows; targeted
//      INSERT for WS_B from WS_A context is BLOCKED by WITH CHECK.
//
// Usage: pnpm --filter @nomik/platform run test:cost
// Env: SUPERUSER_DATABASE_URL (seed + teardown bypassing RLS)
//      OWNER_DATABASE_URL (the consumer's Database — RLS-applying owner role)
//      RLS_TESTER_DATABASE_URL (non-superuser — raw RLS proof)

import pg from 'pg';
import { Database } from '../dist/index.js';
import { randomUUID } from 'node:crypto';

// Defer CostModule import until after Database — it lives in workspaces-api
// (not @nomik/platform), so we pull it from the built source path.
const { CostModule } = await import('../../../services/workspaces-api/dist/modules/cost/application/CostModule.js');

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;
const RLS_URL = process.env.RLS_TESTER_DATABASE_URL || `postgresql://rls_tester:rls_tester_pw@${HOST}:${PORT}/${DB}`;

const WS_A = 'd3aaaaaa-d3aa-d3aa-d3aa-d3aaaaaaaaaa';
const WS_B = 'd3bbbbbb-d3bb-d3bb-d3bb-d3bbbbbbbbbb';
const USER_OWNER = 'd3111111-d311-d311-d311-d31111111111';
const AGENT_ID_A = 'd3a00001-d3a0-d3a0-d3a0-d3a000000001';
const AGENT_ID_B = 'd3b00001-d3b0-d3b0-d3b0-d3b000000001';
const EMAIL_OWNER = 'd3-owner@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeEvent(overrides = {}) {
  return {
    type: 'cost.recorded',
    class: 'routine',
    workspaceId: WS_A,
    actor: { type: 'agent', id: AGENT_ID_A },
    needs_judgment: false,
    priority: 'low',
    emittedAt: new Date().toISOString(),
    payload: {
      eventId: randomUUID(),
      agentId: AGENT_ID_A,
      sessionId: randomUUID(),
      threadId: 't1',
      engine: 'claude',
      model: 'claude-sonnet-4-6',
      mode: 'byok',
      tokensIn: 1024,
      tokensOut: 512,
      costUsd: 0.0123
    },
    ...overrides
  };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  let tester;

  try {
    // ── 0) Cleanup + seed ──────────────────────────────────────────────────
    await su.query(`DELETE FROM workspace.cost_event WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [USER_OWNER]);
    await su.query(`DELETE FROM auth.users WHERE id = $1`, [USER_OWNER]);

    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash) VALUES ($1, $2, 'WS3 owner', 'x')`,
      [USER_OWNER, EMAIL_OWNER]
    );
    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'WS3 owner')`,
      [USER_OWNER]
    );
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'ws3-a', $2), ($3, 'ws3-b', $2)`,
      [WS_A, USER_OWNER, WS_B]
    );
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.cost_event TO rls_tester`).catch(() => {});
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_cost_cap TO rls_tester`).catch(() => {});

    // ── 1) Migration shape ──────────────────────────────────────────────────
    console.log('▶ 1) migrations 060/061: tables + FORCE RLS');
    for (const tbl of ['cost_event', 'workspace_cost_cap']) {
      const rls = (await su.query(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`,
        [`workspace.${tbl}`]
      )).rows[0];
      check(`${tbl}: row security ENABLED`, rls?.relrowsecurity === true, rls);
      check(`${tbl}: row security FORCED`, rls?.relforcerowsecurity === true, rls);
    }
    const ceCols = (await su.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema='workspace' AND table_name='cost_event'`
    )).rows.map((r) => r.column_name);
    for (const col of ['event_id', 'workspace_id', 'agent_id', 'engine', 'model', 'mode', 'cost_usd', 'cap_state']) {
      check(`cost_event has column ${col}`, ceCols.includes(col));
    }

    // ── 2) CostModule.recordEvent — round-trip via the consumer funnel ─────
    console.log('▶ 2) CostModule.recordEvent: zod parse + map + insert');
    const db = new Database({ url: OWNER_URL }, noopLogger);
    const mod = new CostModule(db, noopLogger);

    const e1 = makeEvent();
    const r1 = await mod.recordEvent(e1);
    check('first insert succeeds (inserted=true)', r1.insert.inserted === true, r1);
    check('row.eventId echoes wire payload.eventId', r1.insert.row?.eventId === e1.payload.eventId);
    check('row.workspaceId matches envelope', r1.insert.row?.workspaceId === WS_A);
    check('row.engine=claude, model=claude-sonnet-4-6', r1.insert.row?.engine === 'claude' && r1.insert.row?.model === 'claude-sonnet-4-6');
    check('row.mode=byok (priced=true)', r1.insert.row?.mode === 'byok' && r1.insert.row?.priced === true);
    check('row.costUsd ≈ 0.0123', Math.abs((r1.insert.row?.costUsd ?? 0) - 0.0123) < 1e-9);
    check('row.tokensInput=1024 + tokensOutput=512', r1.insert.row?.tokensInput === 1024 && r1.insert.row?.tokensOutput === 512);

    // ── 3) event_id dedupe (re-emit same event) ────────────────────────────
    console.log('▶ 3) event_id dedupe');
    const r2 = await mod.recordEvent(e1);
    check('re-emit same event → inserted=false (dedupe)', r2.insert.inserted === false);

    // ── 4) Natural-key dedupe (new event_id, same agent/session/ts/thread) ──
    console.log('▶ 4) natural-key dedupe (different event_id, same turn coords)');
    const e2 = { ...e1, payload: { ...e1.payload, eventId: randomUUID() } };
    const r3 = await mod.recordEvent(e2);
    check('new event_id, same (agent,session,ts,thread) → inserted=false', r3.insert.inserted === false);

    // ── 5) Local mode → priced=false ───────────────────────────────────────
    console.log('▶ 5) mode=local → priced=false, cost_usd=0 honored');
    const eLocal = makeEvent({
      payload: {
        eventId: randomUUID(),
        agentId: AGENT_ID_A,
        sessionId: randomUUID(),
        threadId: 't-local',
        engine: 'openai',
        model: 'local-llama-70b',
        mode: 'local',
        tokensIn: 500,
        tokensOut: 200,
        costUsd: 0
      }
    });
    const rLocal = await mod.recordEvent(eLocal);
    check('local insert ok', rLocal.insert.inserted === true);
    check('local row priced=false', rLocal.insert.row?.priced === false);
    check('local row costUsd=0', rLocal.insert.row?.costUsd === 0);

    // ── 6) sumWindow rollup ────────────────────────────────────────────────
    console.log('▶ 6) sumWindow(workspace, day) returns SUM(cost_usd)');
    const sum = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.repo.sumWindow(WS_A, 'day'));
    check('sumWindow ≈ 0.0123 (one priced + one local=0)', Math.abs(sum - 0.0123) < 1e-9, { sum });
    const sumLife = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.repo.sumWindow(WS_A, 'lifetime'));
    check('sumWindow(lifetime) === sumWindow(day) for today-only rows', Math.abs(sumLife - 0.0123) < 1e-9);

    // ── 6b) getUsageRollup — totals + groupBy=model + day + agent (Step 2) ─
    console.log('▶ 6b) getUsageRollup (totals + groupBy=model|day|agent)');
    const rollupTotals = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      mod.repo.getUsageRollup(WS_A)
    );
    check('rollup totals.costUsd ≈ 0.0123', Math.abs(rollupTotals.totals.costUsd - 0.0123) < 1e-9, rollupTotals.totals);
    check('rollup totals.tokensIn = 1024 + 500 = 1524', rollupTotals.totals.tokensIn === 1524, rollupTotals.totals);
    check('rollup totals.tokensOut = 512 + 200 = 712', rollupTotals.totals.tokensOut === 712, rollupTotals.totals);
    check('rollup totals.rowCount = 2', rollupTotals.totals.rowCount === 2);
    check('rollup with no groupBy → empty rows[]', rollupTotals.rows.length === 0);

    const rollupModel = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      mod.repo.getUsageRollup(WS_A, { groupBy: 'model' })
    );
    check('groupBy=model returns 2 rows (sonnet + local-llama)', rollupModel.rows.length === 2, rollupModel.rows);
    const sonnetRow = rollupModel.rows.find((r) => r.key === 'claude-sonnet-4-6');
    const localRow = rollupModel.rows.find((r) => r.key === 'local-llama-70b');
    check('sonnet row carries the priced cost', sonnetRow && Math.abs(sonnetRow.costUsd - 0.0123) < 1e-9, sonnetRow);
    check('local row has cost=0', localRow && localRow.costUsd === 0, localRow);

    const rollupDay = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      mod.repo.getUsageRollup(WS_A, { groupBy: 'day' })
    );
    check('groupBy=day returns at least 1 row (today)', rollupDay.rows.length >= 1, rollupDay.rows);
    check('day key is YYYY-MM-DD shape', /^\d{4}-\d{2}-\d{2}$/.test(rollupDay.rows[0]?.key || ''));

    const rollupAgent = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      mod.repo.getUsageRollup(WS_A, { groupBy: 'agent' })
    );
    check('groupBy=agent returns 1 row (one agent in WS_A)', rollupAgent.rows.length === 1, rollupAgent.rows);
    check('agent row key === AGENT_ID_A', rollupAgent.rows[0]?.key === AGENT_ID_A, rollupAgent.rows[0]);

    // Time window filtering — distant past `to` returns zero.
    const rollupFiltered = await db.runInWorkspace({ workspaceId: WS_A }, () =>
      mod.repo.getUsageRollup(WS_A, { to: new Date('2020-01-01T00:00:00Z') })
    );
    check('rollup with to=2020 returns totals.rowCount=0', rollupFiltered.totals.rowCount === 0, rollupFiltered.totals);

    // ── 6c) CapService — soft/hard classification + cost.cap.* envelopes ───
    console.log('▶ 6c) CapService.evaluate (Step 4)');
    // No cap → 'ok' + no emit.
    const evalNoCap = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.caps.evaluate(WS_A, AGENT_ID_A));
    check('no caps → state=ok + emit=[]', evalNoCap.state === 'ok' && evalNoCap.emit.length === 0);

    // Install a cap that the current sum (0.0123) already breaches the soft
    // threshold of (limit=$0.01, soft_pct=50 → soft at $0.005, hard at $0.01).
    // Sum is 0.0123 ≥ 0.01 → HARD.
    await su.query(
      `INSERT INTO workspace.workspace_cost_cap (workspace_id, window_kind, limit_usd, soft_pct, enabled)
       VALUES ($1, 'day', 0.01, 50, TRUE) ON CONFLICT (workspace_id, window_kind) DO UPDATE
         SET limit_usd = EXCLUDED.limit_usd, soft_pct = EXCLUDED.soft_pct, enabled = TRUE`,
      [WS_A]
    );
    const evalHard = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.caps.evaluate(WS_A, AGENT_ID_A));
    check('cap=$0.01 vs spend=$0.0123 → state=hard', evalHard.state === 'hard', evalHard);
    check('hard eval emits cost.cap.hard envelope', evalHard.emit.length === 1 && evalHard.emit[0].envelope.type === 'cost.cap.hard');
    check('hard envelope class=threshold + needs_judgment=true + priority=high',
      evalHard.emit[0].envelope.class === 'threshold' &&
      evalHard.emit[0].envelope.needs_judgment === true &&
      evalHard.emit[0].envelope.priority === 'high'
    );
    check('hard subject = cost.cap.hard.<wsId>', evalHard.emit[0].subject === `cost.cap.hard.${WS_A}`);

    // Raise the cap so the current spend is in the SOFT band ($0.50 limit,
    // soft_pct=2 → soft at $0.01, hard at $0.50. Sum 0.0123 ≥ 0.01 + < 0.50 → SOFT.)
    await su.query(
      `UPDATE workspace.workspace_cost_cap SET limit_usd = 0.50, soft_pct = 2
         WHERE workspace_id = $1 AND window_kind = 'day'`,
      [WS_A]
    );
    const evalSoft = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.caps.evaluate(WS_A, AGENT_ID_A));
    check('cap=$0.50 + soft_pct=2 vs spend=$0.0123 → state=soft', evalSoft.state === 'soft', evalSoft);
    check('soft eval emits cost.cap.soft envelope', evalSoft.emit.length === 1 && evalSoft.emit[0].envelope.type === 'cost.cap.soft');

    // Raise the cap so the current spend is well below soft (limit=$100,
    // soft_pct=80 → soft at $80, hard at $100). Sum 0.0123 → OK.
    await su.query(
      `UPDATE workspace.workspace_cost_cap SET limit_usd = 100, soft_pct = 80
         WHERE workspace_id = $1 AND window_kind = 'day'`,
      [WS_A]
    );
    const evalOk = await db.runInWorkspace({ workspaceId: WS_A }, () => mod.caps.evaluate(WS_A, AGENT_ID_A));
    check('cap=$100 vs spend=$0.0123 → state=ok + no emit', evalOk.state === 'ok' && evalOk.emit.length === 0);

    await su.query(`DELETE FROM workspace.workspace_cost_cap WHERE workspace_id = $1`, [WS_A]);

    // ── 7) FORCE RLS: WS_B context cannot see WS_A rows + WITH CHECK ───────
    console.log('▶ 7) FORCE RLS isolation');
    tester = new pg.Client({ connectionString: RLS_URL });
    await tester.connect();
    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
    const visB = (await tester.query(`SELECT id FROM workspace.cost_event`)).rows;
    check('WS_B context: no rows (WS_A invisible)', visB.length === 0, { rows: visB.length });

    // Insert a WS_B row via repo path (proper context); then re-test WS_A invisibility.
    const eB = makeEvent({ workspaceId: WS_B, actor: { type: 'agent', id: AGENT_ID_B }, payload: { ...makeEvent().payload, eventId: randomUUID(), agentId: AGENT_ID_B, sessionId: randomUUID() } });
    const rB = await mod.recordEvent(eB);
    check('WS_B insert via repo succeeds', rB.insert.inserted === true);

    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
    const visB2 = (await tester.query(`SELECT workspace_id FROM workspace.cost_event`)).rows;
    check('WS_B context: exactly the WS_B rows', visB2.length === 1 && visB2[0]?.workspace_id === WS_B, visB2);
    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
    const visA = (await tester.query(`SELECT workspace_id FROM workspace.cost_event`)).rows;
    check('WS_A context: only WS_A rows (no WS_B leak)', visA.every((r) => r.workspace_id === WS_A), visA);

    // WITH CHECK — INSERT for WS_B from WS_A context must be blocked.
    let insertBlocked = false;
    try {
      await tester.query(
        `INSERT INTO workspace.cost_event (event_id, workspace_id, agent_id, engine, model, mode, cost_usd)
         VALUES ($1, $2, $3, 'claude', 'x', 'byok', 0)`,
        [randomUUID(), WS_B, AGENT_ID_B]
      );
    } catch (e) {
      insertBlocked = /row-level security|policy/i.test(e.message);
    }
    check('INSERT for WS_B from WS_A context blocked by WITH CHECK', insertBlocked);
  } finally {
    if (tester) { try { await tester.end(); } catch { /* */ } }
    await su.query(`DELETE FROM workspace.cost_event WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM identity.principals WHERE user_id = $1`, [USER_OWNER]).catch(() => {});
    await su.query(`DELETE FROM auth.users WHERE id = $1`, [USER_OWNER]).catch(() => {});
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ cost acceptance FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ cost: ledger round-trip · event_id + natural-key dedupe · local mode · rollup · FORCE RLS — all hold');
}

main().catch((e) => {
  console.error('cost-test error:', e.message, e.stack);
  process.exit(1);
});
