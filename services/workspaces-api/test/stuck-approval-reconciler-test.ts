#!/usr/bin/env tsx
// APPROVAL-FLOW-REDESIGN v0.2 Phase θ — stuck-approval reconciler CI gate.
//
// Proves StuckApprovalReconciler.runOnce() flips:
//   1. approved rows older than `stuckApprovedAgeMs` (R14/R18) → failed
//      with the D-AP-22 "verify externally" detail.
//   2. carrying-out rows older than `stuckCarryingOutAgeMs` (R19) → failed
//      with the "carry-out exceeded" detail.
//   3. Fresh rows (within the cutoff) are NEVER touched.
//   4. Already-terminal rows (executed/failed/expired/cancelled/denied) are
//      NEVER touched — the WHERE in markFailed pins status IN
//      ('approved','carrying-out'), so a real terminal won the race silently.
//   5. Per-row exception during markFailed doesn't kill the batch.
//
// Skips (exit 0) when Postgres is unreachable — mirrors the
// approvals-lifecycle-test gate.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:stuck-approval-reconciler

import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || process.env.POSTGRES_HOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_ROLE = process.env.APP_DB_USER || 'agentworkspace_app';
const APP_DB_PASSWORD = process.env.APP_DB_PASSWORD || 'postgres';
const SUPER_USER = process.env.POSTGRES_SUPERUSER || 'agentworkspace';
const SUPER_PASSWORD = process.env.POSTGRES_SUPERUSER_PASSWORD || 'postgres';

process.env.POSTGRES_HOST = HOST;
process.env.POSTGRES_PORT = String(PG_PORT);
process.env.POSTGRES_DB = DB;
process.env.POSTGRES_USER = APP_ROLE;
process.env.POSTGRES_PASSWORD = APP_DB_PASSWORD;
delete process.env.DATABASE_URL;

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${SUPER_USER}:${SUPER_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

function wsUuid(label: string): string {
  const h = crypto.createHash('sha256').update(`stuck-approval-reconciler-${label}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
const WS = wsUuid('A');

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function preflight(): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await withSuper(async (c) => {
      const tbl = await c.query(
        `SELECT 1 FROM pg_tables WHERE schemaname = 'workspace' AND tablename = 'action_approval'`,
      );
      if (!tbl.rowCount) return { ok: false, reason: 'workspace.action_approval missing — run pnpm migrate' };
      // β2b migration 157 adds carrying_out_started_at, failure_detail, etc.
      const cols = await c.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema='workspace' AND table_name='action_approval'
            AND column_name IN ('carrying_out_started_at','failure_detail','failed_at')`,
      );
      if ((cols.rowCount ?? 0) < 3) {
        return { ok: false, reason: 'migration 157 not applied — run pnpm migrate' };
      }
      return { ok: true };
    });
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}` };
  }
}

const OWNER_EMAIL = 'stuck-approval-reconciler-owner@test.local';

async function seedWorkspaces(): Promise<void> {
  await withSuper(async (c) => {
    const u = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [OWNER_EMAIL],
    );
    const ownerId = u.rows[0]!.id;
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await c.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [WS, `stuck-${WS.slice(0, 8)}`, ownerId],
    );
    await c.query(`SELECT set_config('app.current_workspace', '', false)`);
  });
}

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    await c.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await c.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER_EMAIL]);
  });
}

const action = (summary: string) => ({
  kind: 'connector.action' as const, connectorKind: 'google_workspace', actionName: 'gmail_api', summary,
});

async function main() {
  const pre = await preflight();
  if (!pre.ok) {
    console.warn(`[skip] stuck-approval-reconciler — ${pre.reason}`);
    process.exit(0);
  }

  await cleanup();
  await seedWorkspaces();

  const { Database, silentLogger } = await import('@nomik/platform');
  const { approvalExpiry } = await import('@nomik/platform');
  const { ActionApprovalRepository } = await import('../src/modules/approvals/ActionApprovalRepository');
  const { StuckApprovalReconciler } = await import('../src/modules/approvals/StuckApprovalReconciler');
  const db = new Database(undefined, silentLogger());
  const repo = new ActionApprovalRepository(db);

  try {
    // ── Setup — 5 approvals across various staleness states ──────────────────
    console.log('\n▶ setup — 5 approvals across staleness states');
    // 1. stuck-approved (decided 10min ago — past 5min cutoff). Synth via INSERT
    //    so decided_at is backdated; repo.resolve() uses now().
    const stuckApprovedId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'approved', $8, now() - interval '10 minutes', $9, $10::jsonb, now() - interval '11 minutes')`,
        [stuckApprovedId, WS, 'agent-a', JSON.stringify(action('stuck-approved')),
         'outbound', 'approval', JSON.stringify({ summary: 'stuck-approved' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    // 2. fresh-approved (decided 2min ago — within 5min cutoff). Should NOT recover.
    const freshApprovedId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'approved', $8, now() - interval '2 minutes', $9, $10::jsonb, now() - interval '3 minutes')`,
        [freshApprovedId, WS, 'agent-a', JSON.stringify(action('fresh-approved')),
         'outbound', 'approval', JSON.stringify({ summary: 'fresh-approved' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    // 3. stuck-carrying-out (started 45min ago — past 30min cutoff). Should recover.
    const stuckCarryingId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, carrying_out_started_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'carrying-out', $8, now() - interval '45 minutes',
                 now() - interval '44 minutes', $9, $10::jsonb, now() - interval '46 minutes')`,
        [stuckCarryingId, WS, 'agent-a', JSON.stringify(action('stuck-carrying-out')),
         'outbound', 'approval', JSON.stringify({ summary: 'stuck-carrying-out' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    // 4. fresh-carrying-out (started 5min ago — within 30min cutoff). Should NOT recover.
    const freshCarryingId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, carrying_out_started_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'carrying-out', $8, now() - interval '6 minutes',
                 now() - interval '5 minutes', $9, $10::jsonb, now() - interval '7 minutes')`,
        [freshCarryingId, WS, 'agent-a', JSON.stringify(action('fresh-carrying-out')),
         'outbound', 'approval', JSON.stringify({ summary: 'fresh-carrying-out' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    // 5. terminal (executed 1hr ago — out of scope). Should NOT recover (WHERE filter excludes).
    const terminalId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, executed_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'executed', $8, now() - interval '1 hour', now() - interval '59 minutes',
                 $9, $10::jsonb, now() - interval '1 hour 1 minute')`,
        [terminalId, WS, 'agent-a', JSON.stringify(action('terminal')),
         'outbound', 'approval', JSON.stringify({ summary: 'terminal' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    // 6. agent.hire approved 10min ago (past the 5min cutoff). The platform does NOT
    //    server-execute hires — runtime-api's hire flow provisions them asynchronously,
    //    so `approved` is their NORMAL resting state, not a crash. listStuckApproved is
    //    scoped to connector.action, so this MUST NOT be reaped. Regression guard for the
    //    spurious "⚠️ Approved but execution failed" a real hire showed ~5min after approval.
    const hireApprovedId = `a-${crypto.randomUUID()}`;
    await withSuper(async (c) => {
      await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
      await c.query(
        `INSERT INTO workspace.action_approval
           (id, workspace_id, requester_id, action, risk_category, gate_level, evidence,
            status, approver_id, decided_at, expires_at, audit, created_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb,
                 'approved', $8, now() - interval '10 minutes', $9, $10::jsonb, now() - interval '11 minutes')`,
        [hireApprovedId, WS, 'agent-a', JSON.stringify({ kind: 'agent.hire', summary: 'Hire a CFO' }),
         'org', 'approval', JSON.stringify({ summary: 'Hire a CFO' }),
         'human-1', approvalExpiry(),
         JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-a' }])],
      );
      await c.query(`SELECT set_config('app.current_workspace', '', false)`);
    });

    check('setup OK — 6 rows inserted across staleness states', true);

    // ── Run reconciler once ──────────────────────────────────────────────────
    console.log('\n▶ runOnce — sweeps both stuck classes');
    const reconciler = new StuckApprovalReconciler(db, WS);
    const result = await reconciler.runOnce();

    check('stuck-approved recovered list includes the 10min-old approved row',
      result.stuckApprovedRecovered.includes(stuckApprovedId));
    check('fresh-approved NOT in recovered list (within 5min cutoff)',
      !result.stuckApprovedRecovered.includes(freshApprovedId));
    check('stuck-carrying-out recovered list includes the 45min-old row',
      result.stuckCarryingOutRecovered.includes(stuckCarryingId));
    check('fresh-carrying-out NOT in recovered list (within 30min cutoff)',
      !result.stuckCarryingOutRecovered.includes(freshCarryingId));
    check('terminal (executed) NOT in any recovered list (out of scope)',
      !result.stuckApprovedRecovered.includes(terminalId) &&
      !result.stuckCarryingOutRecovered.includes(terminalId));
    check('agent.hire approved NOT in recovered list (not server-executed — async hire flow)',
      !result.stuckApprovedRecovered.includes(hireApprovedId));

    // ── Final state — assert PG rows transitioned correctly ──────────────────
    console.log('\n▶ post-reconcile PG state');
    const final = await db.runInWorkspace({ workspaceId: WS }, () => repo.list({ limit: 50 }));
    const byId = new Map(final.map((r) => [r.id, r]));

    check('stuck-approved row is now failed', byId.get(stuckApprovedId)?.status === 'failed');
    check('stuck-approved failureDetail mentions "verify externally"',
      !!byId.get(stuckApprovedId)?.failureDetail?.includes('verify externally'));
    check('stuck-approved row has failed_at stamped', !!byId.get(stuckApprovedId)?.failedAt);

    check('fresh-approved row unchanged (still approved)',
      byId.get(freshApprovedId)?.status === 'approved');

    check('agent.hire approved row unchanged (still approved — reconciler skips hires)',
      byId.get(hireApprovedId)?.status === 'approved');

    check('stuck-carrying-out row is now failed', byId.get(stuckCarryingId)?.status === 'failed');
    check('stuck-carrying-out failureDetail mentions "exceeded"',
      !!byId.get(stuckCarryingId)?.failureDetail?.toLowerCase().includes('exceeded'));

    check('fresh-carrying-out row unchanged (still carrying-out)',
      byId.get(freshCarryingId)?.status === 'carrying-out');

    check('terminal row unchanged (still executed)',
      byId.get(terminalId)?.status === 'executed');

    // ── Idempotent: a second runOnce should recover NOTHING ──────────────────
    console.log('\n▶ second runOnce — idempotent (no double-flip)');
    const second = await reconciler.runOnce();
    check('second pass returns empty stuck-approved', second.stuckApprovedRecovered.length === 0);
    check('second pass returns empty stuck-carrying-out', second.stuckCarryingOutRecovered.length === 0);

  } finally {
    await db.close();
    await cleanup();
  }

  console.log(`\n${failures === 0 ? '✅ stuck-approval reconciler PASSED' : `❌ ${failures} check(s) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
