#!/usr/bin/env node
// WS11 §4 acceptance — per-workspace audit log + decisions ledger:
//
//   1. Migration 070 created workspace_audit_log with FORCE RLS + isolation policy.
//   2. AuditLogService.emit (the controller-side funnel) inserts under the
//      workspace's RLS context; outcome ∈ {ok,denied,error}; cross-tenant
//      insert is blocked by WITH CHECK.
//   3. Cross-tenant invisibility: rls_tester scoped to WS_B cannot SELECT WS_A's
//      audit rows; INSERT for WS_B from WS_A context is blocked by WITH CHECK.
//   4. Owner-only HTTP read: GET /v1/workspaces/:id/audit and GET .../audit/:auditId
//      return 200 for an owner, 403 for a member (HTTP-shaped against the live
//      workspaces-api on :3103, mirrors last-owner-http-test pattern).
//
// Usage: pnpm --filter @nomik/platform run test:audit-log
// Env: SUPERUSER_DATABASE_URL (seed + teardown bypassing RLS)
//      OWNER_DATABASE_URL (the service's Database — RLS-applying owner role)
//      RLS_TESTER_DATABASE_URL (non-superuser — raw RLS proof)
//      JWT_PRIVATE_KEY (PEM, same keypair workspaces-api was booted with)
//      WORKSPACES_URL (default http://localhost:3103)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { Database } from '../dist/index.js';

const { AuditLogService, AUDIT_PRIMITIVES } = await import(
  '../../../services/workspaces-api/dist/modules/audit/index.js'
);

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;
const RLS_URL = process.env.RLS_TESTER_DATABASE_URL || `postgresql://rls_tester:rls_tester_pw@${HOST}:${PORT}/${DB}`;
const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

const WS_A = randomUUID();
const WS_B = randomUUID();
const OWNER_EMAIL = `audit-owner-${process.pid}@test.local`;
const MEMBER_EMAIL = `audit-member-${process.pid}@test.local`;

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token, workspaceId) {
  const headers = { 'Content-Type': 'application/json' };
  if (workspaceId) headers['X-Workspace-Id'] = workspaceId;
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, { method, headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  let tester;
  let db;

  try {
    // ── 0) Cleanup + seed (superuser bypasses RLS) ─────────────────────────
    await su.query(`DELETE FROM workspace.workspace_audit_log WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[OWNER_EMAIL, MEMBER_EMAIL]]);

    const owner = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Audit Owner','x') RETURNING id`,
      [OWNER_EMAIL]
    )).rows[0];
    owner.email = OWNER_EMAIL;
    const member = (await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Audit Member','x') RETURNING id`,
      [MEMBER_EMAIL]
    )).rows[0];
    member.email = MEMBER_EMAIL;

    const ownerPrincipal = (await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Audit Owner') RETURNING id`,
      [owner.id]
    )).rows[0].id;
    const memberPrincipal = (await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Audit Member') RETURNING id`,
      [member.id]
    )).rows[0].id;

    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'audit-a',$3),($2,'audit-b',$3)`,
      [WS_A, WS_B, owner.id]
    );
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1,$3,'owner'),($1,$4,'member'),($2,$3,'owner')`,
      [WS_A, WS_B, ownerPrincipal, memberPrincipal]
    );
    await su.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workspace_audit_log TO rls_tester`).catch(() => {});

    // ── 1) Migration shape ──────────────────────────────────────────────────
    console.log('▶ 1) migration 070: table + FORCE RLS + outcome CHECK + no workspaces FK');
    const rls = (await su.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass`,
      ['workspace.workspace_audit_log']
    )).rows[0];
    check('row security ENABLED', rls?.relrowsecurity === true, rls);
    check('row security FORCED', rls?.relforcerowsecurity === true, rls);

    const cols = (await su.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema='workspace' AND table_name='workspace_audit_log'`
    )).rows.map((r) => r.column_name);
    for (const col of ['id', 'workspace_id', 'principal_id', 'primitive', 'ctx', 'outcome', 'created_at']) {
      check(`column ${col} present`, cols.includes(col));
    }

    const outcomeCheck = (await su.query(
      `SELECT pg_get_constraintdef(c.oid) AS def
         FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        WHERE t.relname = 'workspace_audit_log' AND c.contype = 'c'`
    )).rows.find((r) => /outcome/i.test(r.def));
    check('outcome CHECK pins {ok,denied,error}', !!outcomeCheck && /ok.*denied.*error/.test(outcomeCheck.def), outcomeCheck);

    // No FK to workspaces → audit survives erase. Confirm there's no FK row.
    const fkRow = (await su.query(
      `SELECT confrelid::regclass::text AS ref
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.conrelid = 'workspace.workspace_audit_log'::regclass`
    )).rows.find((r) => r.ref === 'workspace.workspaces');
    check('no FK to workspace.workspaces (audit survives erase)', !fkRow, fkRow);

    // ── 2) AuditLogService.emit — every primitive + outcomes round-trip ────
    console.log('▶ 2) AuditLogService.emit: primitive coverage + outcome variants');
    db = new Database({ url: OWNER_URL }, noopLogger);
    const svc = new AuditLogService(db, noopLogger);

    const e1 = await svc.emit({
      workspaceId: WS_A,
      principalId: ownerPrincipal,
      primitive: AUDIT_PRIMITIVES.MEMBER_ADD,
      ctx: { targetPrincipalId: memberPrincipal, role: 'member' },
    });
    check('member.add emit returns an entry', !!e1 && e1.primitive === AUDIT_PRIMITIVES.MEMBER_ADD, e1);
    check('emit echoes workspace + principal', e1?.workspaceId === WS_A && e1?.principalId === ownerPrincipal);
    check('default outcome=ok', e1?.outcome === 'ok');
    check('ctx jsonb round-trips', e1?.ctx?.role === 'member' && e1?.ctx?.targetPrincipalId === memberPrincipal);

    const primitives = [
      AUDIT_PRIMITIVES.MEMBER_CHANGE_ROLE,
      AUDIT_PRIMITIVES.MEMBER_REMOVE,
      AUDIT_PRIMITIVES.VAULT_GRANT,
      AUDIT_PRIMITIVES.VAULT_REVOKE,
      AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE,
      AUDIT_PRIMITIVES.AUTONOMY_UPDATE,
      AUDIT_PRIMITIVES.GDPR_EXPORT,
      AUDIT_PRIMITIVES.GDPR_ERASE,
    ];
    for (const p of primitives) {
      const r = await svc.emit({ workspaceId: WS_A, principalId: ownerPrincipal, primitive: p, ctx: { trace: 'audit-test' } });
      check(`emit ${p} → row written`, !!r && r.primitive === p);
    }

    const denied = await svc.emit({ workspaceId: WS_A, principalId: ownerPrincipal, primitive: AUDIT_PRIMITIVES.MEMBER_REMOVE, ctx: { reason: 'last-owner-floor' }, outcome: 'denied' });
    check('outcome=denied accepted', denied?.outcome === 'denied');
    const errored = await svc.emit({ workspaceId: WS_A, principalId: ownerPrincipal, primitive: AUDIT_PRIMITIVES.AUTONOMY_UPDATE, ctx: { error: 'boom' }, outcome: 'error' });
    check('outcome=error accepted', errored?.outcome === 'error');

    const listed = await db.runInWorkspace({ workspaceId: WS_A }, () => svc.list(WS_A, { limit: 100 }));
    check('list ≥ 1 + primitive count + 2 variant outcomes', listed.length >= 1 + primitives.length + 2, { count: listed.length });
    check('list rows belong to WS_A only', listed.every((r) => r.workspaceId === WS_A));
    const fetched = await db.runInWorkspace({ workspaceId: WS_A }, () => svc.getById(WS_A, e1.id));
    check('getById returns the emitted entry', fetched?.id === e1.id && fetched?.primitive === AUDIT_PRIMITIVES.MEMBER_ADD);

    // ── 3) Cross-tenant invisibility (FORCE RLS) ──────────────────────────
    console.log('▶ 3) FORCE RLS: cross-tenant audit rows invisible');
    tester = new pg.Client({ connectionString: RLS_URL });
    await tester.connect();
    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
    const visB = (await tester.query(`SELECT id FROM workspace.workspace_audit_log`)).rows;
    check('WS_B context: 0 rows (WS_A invisible)', visB.length === 0, { rows: visB.length });

    const eB = await svc.emit({
      workspaceId: WS_B,
      principalId: ownerPrincipal,
      primitive: AUDIT_PRIMITIVES.KILLSWITCH_TOGGLE,
      ctx: { active: true, reason: 'test' },
    });
    check('WS_B emit succeeds', !!eB, eB);

    await tester.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
    const visAonly = (await tester.query(`SELECT workspace_id FROM workspace.workspace_audit_log`)).rows;
    check('WS_A context: only WS_A rows (no WS_B leak)', visAonly.length > 0 && visAonly.every((r) => r.workspace_id === WS_A), { count: visAonly.length });

    let insertBlocked = false;
    try {
      await tester.query(
        `INSERT INTO workspace.workspace_audit_log (workspace_id, principal_id, primitive, outcome)
         VALUES ($1, $2, 'member.add', 'ok')`,
        [WS_B, ownerPrincipal]
      );
    } catch (e) {
      insertBlocked = /row-level security|policy/i.test(e.message);
    }
    check('INSERT for WS_B from WS_A context blocked by WITH CHECK', insertBlocked);

    // ── 4) HTTP-shaped: owner reads, member 403s ───────────────────────────
    console.log('▶ 4) HTTP: member → 403, owner → 200');
    const ownerToken = mintToken(owner);
    const memberToken = mintToken(member);

    // GET list — member is forbidden.
    const memberList = await http('GET', `/v1/workspaces/${WS_A}/audit`, memberToken, WS_A);
    check(`GET /v1/workspaces/:id/audit as member → 403 (got ${memberList.status})`, memberList.status === 403,
      memberList.status === 200 ? 'REGRESSION: member was allowed to read the audit log' : '');

    // GET list — owner gets 200 + entries.
    const ownerList = await http('GET', `/v1/workspaces/${WS_A}/audit`, ownerToken, WS_A);
    check(`GET /v1/workspaces/:id/audit as owner → 200 (got ${ownerList.status})`, ownerList.status === 200, ownerList.body);
    const entries = ownerList.body?.data?.entries;
    check('owner list response carries entries array', Array.isArray(entries), ownerList.body);
    check('owner list contains the emitted MEMBER_ADD row', entries?.some((r) => r.primitive === AUDIT_PRIMITIVES.MEMBER_ADD), entries?.length);
    check('owner list rows all belong to WS_A', entries?.every((r) => r.workspaceId === WS_A));

    // GET one — owner 200, member 403.
    const oneId = entries?.[0]?.id;
    check('a row exists to fetch by id', !!oneId, entries);
    if (oneId) {
      const memberOne = await http('GET', `/v1/workspaces/${WS_A}/audit/${oneId}`, memberToken, WS_A);
      check(`GET .../audit/:auditId as member → 403 (got ${memberOne.status})`, memberOne.status === 403);
      const ownerOne = await http('GET', `/v1/workspaces/${WS_A}/audit/${oneId}`, ownerToken, WS_A);
      check(`GET .../audit/:auditId as owner → 200 (got ${ownerOne.status})`, ownerOne.status === 200, ownerOne.body);
      check('owner one-fetch echoes the id', ownerOne.body?.data?.entry?.id === oneId);
    }

    // Cross-workspace: the owner asking about WS_B (where they ARE owner) sees
    // only WS_B rows — proof that the RLS context is bound per-request.
    const ownerListB = await http('GET', `/v1/workspaces/${WS_B}/audit`, ownerToken, WS_B);
    check(`GET /v1/workspaces/WS_B/audit as owner → 200 (got ${ownerListB.status})`, ownerListB.status === 200, ownerListB.body);
    const entriesB = ownerListB.body?.data?.entries;
    check('owner WS_B list contains only WS_B rows', Array.isArray(entriesB) && entriesB.every((r) => r.workspaceId === WS_B), entriesB);
  } finally {
    if (db) { try { await db.close(); } catch { /* */ } }
    if (tester) { try { await tester.end(); } catch { /* */ } }
    await su.query(`DELETE FROM workspace.workspace_audit_log WHERE workspace_id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]).catch(() => {});
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[OWNER_EMAIL, MEMBER_EMAIL]]).catch(() => {});
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ audit-log acceptance FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ audit-log: migration · emit funnel · primitive coverage · variant outcomes · FORCE RLS isolation · owner-only HTTP — all hold');
}

main().catch((e) => {
  console.error('audit-log-test error:', e instanceof Error ? e.message : String(e), e.stack);
  process.exit(1);
});
