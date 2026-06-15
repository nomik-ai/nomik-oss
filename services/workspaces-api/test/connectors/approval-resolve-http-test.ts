#!/usr/bin/env tsx
// ACTION-APPROVAL-GATE.md P3 — approval resolve surface (HTTP) CI gate.
//
// Boots WorkspaceServiceApp in-process and proves the new resolve route:
//   POST /v1/workspaces/:ws/approvals/:id/resolve
//     • a human owner approving a held connector action → 200, the PLATFORM
//       executes it server-side (github stub hit), record status=executed;
//     • an unknown approval id → 404;
//     • GET /v1/workspaces/:ws/approvals lists the pending row.
// The route mounts requireHuman() (capabilities `approval.resolve`) — the same
// human-only middleware credential.grant uses — so an agent self-approving is
// 403'd at the boundary (that middleware has its own CI coverage).
//
// Skips when Postgres is unreachable. Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:approval-resolve-http

import pg from 'pg';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import http from 'node:http';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '99999999-9999-4999-8999-999999999999';
const EMAIL_OWNER = 'approval-http-owner@test.local';

const mint = (userId: string, email: string) =>
  jwt.sign(
    { userId, email, displayName: email, isActive: true, isEmailVerified: true },
    TEST_PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m', jwtid: `test-sess-${userId}` },
  );

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

// Stub api.github.com so the approved action's execution doesn't hit the network.
let githubCalls = 0;
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.startsWith('https://api.github.com/')) {
    githubCalls++;
    return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

async function preflight(su: pg.Client): Promise<boolean> {
  const t = await su.query(`SELECT 1 FROM pg_tables WHERE schemaname='workspace' AND tablename='action_approval'`);
  return (t.rowCount ?? 0) > 0;
}

async function main() {
  let su: pg.Client;
  try {
    su = new pg.Client({ connectionString: SUPER_URL });
    await su.connect();
  } catch (err) {
    console.warn(`[skip] approval-resolve-http — Postgres unreachable: ${(err as Error).message}`);
    process.exit(0);
  }
  if (!(await preflight(su))) {
    console.warn('[skip] approval-resolve-http — workspace.action_approval missing (run pnpm migrate)');
    await su.end();
    process.exit(0);
  }

  const { encryptSecret } = await import('@nomik/platform');
  let server: http.Server | undefined;
  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email=$1`, [EMAIL_OWNER]);

    const u = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active) VALUES ($1,$1,'x',true) RETURNING id`,
      [EMAIL_OWNER],
    );
    const ownerUserId = u.rows[0]!.id;
    const p = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human',$1,$2)
       ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`,
      [ownerUserId, EMAIL_OWNER],
    );
    const ownerPrincipalId = p.rows[0]!.id;

    await su.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await su.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'approval-http-ws',$2)`, [WS, ownerUserId]);
    await su.query(`SELECT set_config('app.current_workspace','',false)`);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role=EXCLUDED.role`,
      [WS, ownerPrincipalId],
    );

    // A github binding + vault row so the approved action can execute.
    const bindingId = crypto.randomUUID();
    const keyName = `connector:github:${bindingId}`;
    await su.query(
      `INSERT INTO workspace.vault_secrets (workspace_id,key_name,ciphertext,created_by_principal_id) VALUES ($1,$2,$3,$4)`,
      [WS, keyName, encryptSecret(JSON.stringify({ access_token: 'ghp_http' }), WS), ownerPrincipalId],
    );
    await su.query(
      `INSERT INTO workspace.connector_binding (id,workspace_id,kind,status,credentials_vault_ref,created_by_principal_id,auth_mode)
       VALUES ($1,$2,'github','active',$3,$4,'oauth')`,
      [bindingId, WS, keyName, ownerPrincipalId],
    );

    // Seed a pending approval directly (as if an agent's dispatch had held it).
    const approvalId = `a-${crypto.randomUUID()}`;
    const action = { kind: 'connector.action', connectorKind: 'github', bindingId, actionName: 'api', input: { method: 'rest.search.code', params: { q: 'repo:o/r x' } }, summary: 'Connector action github.api' };
    await su.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.action_approval
         (id, workspace_id, requester_id, action, risk_category, gate_level, evidence, channel_id, status, expires_at, audit)
       VALUES ($1,$2,'agent-x',$3::jsonb,'release','approval',$4::jsonb,'global','pending',$5,$6::jsonb)`,
      [approvalId, WS, JSON.stringify(action), JSON.stringify({ summary: action.summary }),
       new Date(Date.now() + 3600_000).toISOString(),
       JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-x' }])],
    );
    await su.query(`SELECT set_config('app.current_workspace','',false)`);

    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    server = http.createServer(svc.getApp());
    await new Promise<void>((r) => server!.listen(0, () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const tokenOwner = mint(ownerUserId, EMAIL_OWNER);

    const req = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${tokenOwner}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });

    // GET pending list
    console.log('\n▶ GET /approvals lists the pending row');
    let r = await req('GET', `/v1/workspaces/${WS}/approvals`);
    check('list → 200', r.status === 200);
    const listBody = (await r.json()) as { data?: { approvals?: Array<{ id: string; status: string }> } };
    check('pending approval present', !!listBody.data?.approvals?.some((a) => a.id === approvalId && a.status === 'pending'));

    // POST resolve approve → executes server-side
    console.log('\n▶ human approve → 200 + platform executes server-side');
    githubCalls = 0;
    r = await req('POST', `/v1/workspaces/${WS}/approvals/${approvalId}/resolve`, { decision: 'approve' });
    check('resolve → 200', r.status === 200, await r.clone().text());
    const body = (await r.json()) as { data?: { executed?: boolean; changed?: boolean; approval?: { status: string } } };
    check('changed=true', body.data?.changed === true);
    check('executed=true', body.data?.executed === true);
    check('record status executed', body.data?.approval?.status === 'executed');
    check('github handler ran exactly once', githubCalls === 1);

    // Unknown id → 404
    console.log('\n▶ unknown approval id → 404');
    r = await req('POST', `/v1/workspaces/${WS}/approvals/a-does-not-exist/resolve`, { decision: 'approve' });
    check('unknown → 404', r.status === 404);

    // ── STANDING GRANTS endpoints (v0.4) ─────────────────────────────────────
    // The prior approve+execute should have created a grant via
    // ActionApprovalService.maybeCreateGrant. Verify GET /grants returns it.
    console.log('\n▶ GET /grants lists the grant just auto-created on approve');
    r = await req('GET', `/v1/workspaces/${WS}/grants`);
    check('grants list → 200', r.status === 200);
    const grantsBody = (await r.json()) as { data?: { grants?: Array<{ id: string; verb: string; connectorKind: string; actionName: string }> } };
    const list = grantsBody.data?.grants ?? [];
    check('at least one grant present', list.length >= 1);
    const writeGrant = list.find((g) => g.connectorKind === 'github' && g.verb === 'write');
    check('grant has expected (kind, verb)', !!writeGrant);

    // Revoke that grant → 200, then GET shows it gone.
    if (writeGrant) {
      console.log('\n▶ POST /grants/:id/revoke → 200');
      r = await req('POST', `/v1/workspaces/${WS}/grants/${writeGrant.id}/revoke`, { reason: 'http test' });
      check('revoke → 200', r.status === 200, await r.clone().text());
      const revokeBody = (await r.json()) as { data?: { grant?: { revokedAt?: string }; changed?: boolean } };
      check('revoke.changed=true', revokeBody.data?.changed === true);
      check('revokedAt populated', !!revokeBody.data?.grant?.revokedAt);

      // Second revoke → 404 (no longer active under the partial-unique index).
      r = await req('POST', `/v1/workspaces/${WS}/grants/${writeGrant.id}/revoke`, { reason: 'replay' });
      check('idempotent revoke → 404 on replay', r.status === 404);

      // GET /grants now empty.
      r = await req('GET', `/v1/workspaces/${WS}/grants`);
      const after = (await r.json()) as { data?: { grants?: unknown[] } };
      check('grants list now empty', (after.data?.grants ?? []).length === 0);
    }

    // Bad input → 400 (strict zod schema rejects unknown keys).
    console.log('\n▶ revoke with unknown body key → 400');
    r = await req('POST', `/v1/workspaces/${WS}/grants/00000000-0000-0000-0000-000000000000/revoke`, { unknown_key: 'x' });
    check('revoke bad-body → 400', r.status === 400);

    // ── CANCEL CASCADE (v0.4) ────────────────────────────────────────────────
    // Create a fresh pending approval, cancel it via the operator endpoint,
    // verify the approval is cancelled AND any grant tied to it would also
    // be revoked (here we just verify the response shape includes
    // grantsRevoked since we don't create a grant on a non-executed cancel).
    console.log('\n▶ POST /approvals/:id/cancel → cancels pending');
    const newApprovalId = `a-${crypto.randomUUID()}`;
    await su.query(
      `INSERT INTO workspace.action_approval
         (id, workspace_id, requester_id, action, risk_category, gate_level, evidence, status, expires_at, audit)
       VALUES ($1, $2, 'agent-test', $3::jsonb, 'release', 'approval', $4::jsonb, 'pending', now() + interval '1 day', $5::jsonb)`,
      [newApprovalId, WS,
        JSON.stringify({ kind: 'connector.action', connectorKind: 'github', actionName: 'api', input: { method: 'rest.issues.create', params: { owner: 'o', repo: 'r' } }, bindingId, summary: 'test' }),
        JSON.stringify({ summary: 'test' }),
        JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-test' }])],
    );
    r = await req('POST', `/v1/workspaces/${WS}/approvals/${newApprovalId}/cancel`, { reason: 'no longer needed' });
    check('cancel → 200', r.status === 200, await r.clone().text());
    const cancelBody = (await r.json()) as { data?: { approval?: { status: string }; changed?: boolean; grantsRevoked?: string[] } };
    check('cancel.changed=true', cancelBody.data?.changed === true);
    check('approval now cancelled', cancelBody.data?.approval?.status === 'cancelled');
    check('grantsRevoked is array', Array.isArray(cancelBody.data?.grantsRevoked));

    // ── CANCEL CASCADE end-to-end: grant tied to a cancelled approval IS revoked
    // Insert an executed approval AND a grant tied to it; cancel the approval;
    // assert grantsRevoked contains the grant id AND the grant row is in fact
    // revoked at the DB level (defense vs the route returning an empty array
    // while skipping the revoke).
    console.log('\n▶ cancel-cascade end-to-end: grant revoked when source approval cancelled');
    const executedApprovalId = `a-${crypto.randomUUID()}`;
    await su.query(
      `INSERT INTO workspace.action_approval
         (id, workspace_id, requester_id, action, risk_category, gate_level, evidence, status, expires_at, audit)
       VALUES ($1, $2, 'agent-cascade', $3::jsonb, 'release', 'approval', $4::jsonb, 'executed', now() + interval '1 day', $5::jsonb)`,
      [executedApprovalId, WS,
        JSON.stringify({ kind: 'connector.action', connectorKind: 'github', actionName: 'api', input: { method: 'rest.issues.create', params: { owner: 'o', repo: 'r' } }, bindingId, summary: 'test cascade' }),
        JSON.stringify({ summary: 'test cascade' }),
        JSON.stringify([{ at: new Date().toISOString(), event: 'requested', by: 'agent-cascade' }, { at: new Date().toISOString(), event: 'executed', by: 'system' }])],
    );
    const grantInsert = await su.query<{ id: string }>(
      `INSERT INTO workspace.action_grant
         (workspace_id, requester_id, connector_kind, action_name, verb, granted_by, approval_id)
       VALUES ($1, 'agent-cascade', 'github', 'api', 'write', 'human-cascade', $2)
       RETURNING id`,
      [WS, executedApprovalId],
    );
    const grantId = grantInsert.rows[0]!.id;
    // The executed-approval row can't be cancelled by the regular flow (the
    // repo's cancel WHERE pins status='pending'); so this test only exercises
    // the CASCADE side. cancelAndCascade always tries to revoke grants tied
    // to the approval id regardless of whether the cancel actually flipped
    // status, by design (operator's intent is to terminate standing access).
    r = await req('POST', `/v1/workspaces/${WS}/approvals/${executedApprovalId}/cancel`, { reason: 'cascade test' });
    check('cascade cancel → 200', r.status === 200, await r.clone().text());
    const cascadeBody = (await r.json()) as { data?: { grantsRevoked?: string[] } };
    check('grantsRevoked includes our grant id',
      Array.isArray(cascadeBody.data?.grantsRevoked) &&
      cascadeBody.data.grantsRevoked.includes(grantId));
    // Verify at the DB layer the grant is actually revoked.
    const grantCheck = await su.query<{ revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT revoked_at, revoke_reason FROM workspace.action_grant WHERE id = $1`,
      [grantId],
    );
    check('grant.revoked_at populated in DB', grantCheck.rows[0]?.revoked_at != null);
    check('grant.revoke_reason mentions cascade or operator',
      typeof grantCheck.rows[0]?.revoke_reason === 'string' &&
      /cascad|cancel/i.test(grantCheck.rows[0]!.revoke_reason!));
  } finally {
    if (server) server.close();
    await su.query(`DELETE FROM workspace.workspaces WHERE id=$1`, [WS]);
    await su.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email=$1)`, [EMAIL_OWNER]);
    await su.query(`DELETE FROM auth.users WHERE email=$1`, [EMAIL_OWNER]);
    await su.end();
    globalThis.fetch = realFetch;
  }

  console.log(`\n${failures === 0 ? '✅ approval resolve HTTP PASSED' : `❌ ${failures} check(s) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('fatal:', e); process.exit(2); });
