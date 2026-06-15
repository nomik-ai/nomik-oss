#!/usr/bin/env node
// D4 + D14 acceptance — proves the workspace_autonomy table + repo + gate:
//
//   1. Migration 042 created the table with FORCE RLS + isolation policy.
//   2. Repo PUT → GET round-trip: posture persists; updated_by/updated_at recorded.
//   3. UPSERT is idempotent: re-PUTting the same body overwrites cleanly + bumps timestamp.
//   4. FORCE RLS holds: rls_tester role under workspace B's context CANNOT see WS_A's row
//      (the gate cannot be bypassed at the DB layer).
//   5. requireRole('owner') middleware: a member-role principal is denied 403; an
//      owner-role principal passes — same gate function the autonomyRoutes mounts.
//
// Self-contained: seeds 2 workspaces + 2 principals, runs assertions, cleans up.
//
// Usage: pnpm --filter @nomik/platform run test:autonomy
// Env: SUPERUSER_DATABASE_URL (seed + teardown bypassing RLS)
//      OWNER_DATABASE_URL (Database the gate runs against — reads non-FORCEd
//                          membership tables; this is what *-api boot with)
//      RLS_TESTER_DATABASE_URL (non-superuser; RLS applies — proves isolation)
//      PGHOST/PGPORT for fallback connection strings against the consolidated DB.

import pg from 'pg';
import { Database, requireRole, silentLogger } from '../dist/index.js';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;
const RLS_URL = process.env.RLS_TESTER_DATABASE_URL || `postgresql://rls_tester:rls_tester_pw@${HOST}:${PORT}/${DB}`;

const WS_A = 'd4aaaaaa-d4aa-d4aa-d4aa-d4aaaaaaaaaa';
const WS_B = 'd4bbbbbb-d4bb-d4bb-d4bb-d4bbbbbbbbbb';
const USER_OWNER = 'd4111111-d411-d411-d411-d41111111111';
const USER_MEMBER = 'd4222222-d422-d422-d422-d42222222222';
const EMAIL_OWNER = 'd4-owner@test.local';
const EMAIL_MEMBER = 'd4-member@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
const eqJson = (a, b) => canon(a) === canon(b);

// Match the pattern of authz-negative-test.mjs: drive a middleware to completion.
function runMw(mw, userId, workspaceId) {
  return new Promise((resolve) => {
    let status = 200;
    const req = { user: { id: userId }, params: { id: workspaceId }, path: '/v1/workspaces/:id/autonomy', query: {}, body: {} };
    const res = {
      setHeader() {},
      status(c) { status = c; return this; },
      json() { resolve({ status, nextCalled: false }); }
    };
    mw(req, res, () => resolve({ status, nextCalled: true }));
  });
}

const POSTURE_A = {
  money: 'suggest',
  releases: 'suggest',
  outbound: 'one-click',
  code: 'one-click',
  data: 'suggest',
  routine: 'auto'
};
const POSTURE_B = { ...POSTURE_A, money: 'auto', routine: 'suggest' };

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  let ownerPid, memberPid;
  let tester;

  try {
    // ── 0) Cleanup any prior run + seed ────────────────────────────────────
    await su.query(`DELETE FROM workspace.workspace_autonomy WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`, [[USER_OWNER, USER_MEMBER]]);
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_OWNER, USER_MEMBER]]);

    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash) VALUES
         ($1, $3, 'D4 owner', 'x'),
         ($2, $4, 'D4 member', 'x')`,
      [USER_OWNER, USER_MEMBER, EMAIL_OWNER, EMAIL_MEMBER]
    );
    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name)
       SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)`,
      [[USER_OWNER, USER_MEMBER]]
    );
    ownerPid = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [USER_OWNER])).rows[0].id;
    memberPid = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [USER_MEMBER])).rows[0].id;

    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'd4-ws-a', $2), ($3, 'd4-ws-b', $4)`,
      [WS_A, USER_OWNER, WS_B, USER_OWNER]
    );
    // USER_OWNER is owner of WS_A; USER_MEMBER is member of WS_A (NOT in WS_B).
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES
         ($1, $2, 'owner'),
         ($1, $3, 'member'),
         ($4, $2, 'owner')`,
      [WS_A, ownerPid, memberPid, WS_B]
    );
    // The rls_tester role needs SELECT/INSERT/UPDATE/DELETE on the new table —
    // mirrors how every other workspace.* table gets granted in the CI bootstrap.
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_autonomy TO rls_tester`);

    // ── 1) Migration shape: table + FORCE RLS + policy ─────────────────────
    console.log('▶ 1) migration 042: table + FORCE RLS');
    const rls = (await su.query(`
      SELECT relrowsecurity, relforcerowsecurity
      FROM pg_class WHERE oid = 'workspace.workspace_autonomy'::regclass
    `)).rows[0];
    check('workspace_autonomy: row security ENABLED', rls.relrowsecurity === true, rls);
    check('workspace_autonomy: row security FORCED', rls.relforcerowsecurity === true, rls);
    const policies = (await su.query(`
      SELECT policyname FROM pg_policies WHERE schemaname = 'workspace' AND tablename = 'workspace_autonomy'
    `)).rows.map((r) => r.policyname);
    check('workspace_autonomy_isolation policy installed', policies.includes('workspace_autonomy_isolation'), policies);
    const cols = (await su.query(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'workspace' AND table_name = 'workspace_autonomy'
      ORDER BY ordinal_position
    `)).rows;
    const colNames = cols.map((c) => c.column_name);
    check('workspace_id column', colNames.includes('workspace_id'));
    check('posture column (jsonb)', cols.find((c) => c.column_name === 'posture')?.data_type === 'jsonb');
    check('updated_by_principal_id column', colNames.includes('updated_by_principal_id'));
    check('updated_at column', colNames.includes('updated_at'));

    // ── 2) PUT → GET round-trip (superuser path; RLS isn't the subject here) ──
    console.log('▶ 2) PUT → GET round-trip');
    await su.query(
      `INSERT INTO workspace.workspace_autonomy (workspace_id, posture, updated_by_principal_id)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (workspace_id) DO UPDATE
         SET posture = EXCLUDED.posture,
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = now()`,
      [WS_A, JSON.stringify(POSTURE_A), ownerPid]
    );
    const r1 = (await su.query(
      `SELECT posture, updated_by_principal_id FROM workspace.workspace_autonomy WHERE workspace_id = $1`,
      [WS_A]
    )).rows[0];
    check('PUT then GET returns the same posture', eqJson(r1?.posture, POSTURE_A), { got: r1?.posture, want: POSTURE_A });
    check('updated_by_principal_id recorded', r1?.updated_by_principal_id === ownerPid);

    // ── 3) Idempotent UPSERT ───────────────────────────────────────────────
    console.log('▶ 3) UPSERT is idempotent');
    const firstAt = (await su.query(`SELECT updated_at FROM workspace.workspace_autonomy WHERE workspace_id = $1`, [WS_A])).rows[0]?.updated_at;
    await new Promise((r) => setTimeout(r, 50));
    await su.query(
      `INSERT INTO workspace.workspace_autonomy (workspace_id, posture, updated_by_principal_id)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (workspace_id) DO UPDATE
         SET posture = EXCLUDED.posture,
             updated_by_principal_id = EXCLUDED.updated_by_principal_id,
             updated_at = now()`,
      [WS_A, JSON.stringify(POSTURE_A), ownerPid]
    );
    const r2 = (await su.query(`SELECT posture, updated_at FROM workspace.workspace_autonomy WHERE workspace_id = $1`, [WS_A])).rows[0];
    check('posture identical after re-PUT', eqJson(r2.posture, POSTURE_A));
    check('updated_at advanced after re-PUT', r2.updated_at > firstAt);

    // Seed WS_B's row so the RLS isolation test has TWO rows to scope between.
    await su.query(
      `INSERT INTO workspace.workspace_autonomy (workspace_id, posture, updated_by_principal_id)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (workspace_id) DO UPDATE SET posture = EXCLUDED.posture`,
      [WS_B, JSON.stringify(POSTURE_B), ownerPid]
    );

    // ── 4) FORCE RLS: cross-tenant row invisible (rls_tester role) ─────────
    console.log('▶ 4) FORCE RLS: rls_tester scoped to WS_B cannot see WS_A');
    tester = new pg.Client({ connectionString: RLS_URL });
    await tester.connect();
    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);

    const visibleFromB = (await tester.query(`SELECT workspace_id FROM workspace.workspace_autonomy`)).rows;
    check('WS_B context returns exactly 1 row', visibleFromB.length === 1, { rows: visibleFromB });
    check('WS_B context returns WS_B (NOT WS_A)', visibleFromB[0]?.workspace_id === WS_B, { row: visibleFromB[0] });
    const targetedA = (await tester.query(`SELECT workspace_id FROM workspace.workspace_autonomy WHERE workspace_id = $1`, [WS_A])).rows;
    check('targeted SELECT for WS_A from WS_B context → 0 rows (policy qualifies WHERE)', targetedA.length === 0);

    // Now flip context to WS_A and confirm.
    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
    const visibleFromA = (await tester.query(`SELECT workspace_id FROM workspace.workspace_autonomy`)).rows;
    check('WS_A context returns exactly 1 row', visibleFromA.length === 1);
    check('WS_A context returns WS_A', visibleFromA[0]?.workspace_id === WS_A);

    // INSERT/UPDATE under WS_A context CANNOT target WS_B (WITH CHECK).
    let insertBlocked = false;
    try {
      await tester.query(
        `INSERT INTO workspace.workspace_autonomy (workspace_id, posture) VALUES ($1, '{}'::jsonb)`,
        [WS_B]
      );
    } catch (e) {
      insertBlocked = /row-level security|policy/i.test(e.message);
    }
    check('INSERT for WS_B from WS_A context blocked by RLS WITH CHECK', insertBlocked);

    // ── 5) requireRole('owner') middleware: member denied, owner allowed ───
    console.log('▶ 5) requireRole(owner): non-owner gets 403');
    const db = new Database({ url: OWNER_URL }, silentLogger());
    const owner = requireRole(db, 'owner', { workspaceParam: 'id' });

    // Owner of WS_A → next() called.
    const okOwner = await runMw(owner, USER_OWNER, WS_A);
    check('owner of WS_A → owner gate passes (next called)', okOwner.nextCalled === true, okOwner);

    // Member-only of WS_A → 403 (role floor — D14: only the owner sets the dial).
    const denyMember = await runMw(owner, USER_MEMBER, WS_A);
    check('member-only → owner gate denies 403', denyMember.status === 403 && denyMember.nextCalled === false, denyMember);

    // Member-of-WS_A → cross-tenant attempt at WS_B → 403 (membership lookup misses).
    const denyCross = await runMw(owner, USER_MEMBER, WS_B);
    check('non-member of WS_B → owner gate denies 403 (cross-tenant)', denyCross.status === 403 && denyCross.nextCalled === false, denyCross);

  } finally {
    if (tester) { try { await tester.end(); } catch { /* */ } }
    await su.query(`DELETE FROM workspace.workspace_autonomy WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`, [[USER_OWNER, USER_MEMBER]]).catch(() => {});
    await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[USER_OWNER, USER_MEMBER]]).catch(() => {});
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ autonomy acceptance FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ autonomy: round-trip · idempotent UPSERT · FORCE RLS · owner-only gate — all hold');
}

main().catch((e) => {
  console.error('autonomy-test error:', e.message, e.stack);
  process.exit(1);
});
