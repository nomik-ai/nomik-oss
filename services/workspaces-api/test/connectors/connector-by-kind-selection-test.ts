#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §1 / D-CPBH-1 — by-kind dispatch gate.
//
// The headline D1 bug: a workspace gmail + a member's PERSONAL gmail are both
// kind=google_workspace, but the MCP registered the tool PER BINDING and the
// dispatch URL baked a single binding.id — so the two collided (last-wins) and
// "fetch MY email" was unreachable whenever a workspace binding of the same kind
// coexisted. The fix moves dispatch to BY KIND: the new route
//   POST /v1/workspaces/:ws/connectors/:kind/actions/:actionName
// resolves kind → the right binding for the SERVER-TRUSTED acting principal
// (ConnectionResolver: my-personal > workspace-shared > deny) at call time.
//
// This gate seeds BOTH a workspace-shared github binding AND a member's personal
// github binding (the coexistence that broke pre-fix) with DIFFERENT vault tokens,
// then drives the by-kind route and asserts WHICH token reached the handler:
//   - the personal-binding owner (acting=her own principal) → HER token.
//   - a different member with no personal binding (acting=his principal) → the
//     workspace-shared token (precedence fallback).
// It MUST FAIL on the pre-fix code: there was no by-kind route at all (404).
//
// Acting-principal *derivation* (the unforgeable X-Waker-Assertion for agents) is
// proven separately by acting-principal-unspoofable-test.ts; the precedence logic
// by connection-resolver-test.ts. This gate proves the two meet end-to-end on the
// live HTTP route.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-by-kind-selection

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import http from 'http';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '8b1c0de5-0000-4000-8000-00000000b1cd';
const EMAIL_OWNER = 'bykind-owner@test.local'; // member, NO personal github → falls back to workspace-shared
const EMAIL_ALICE = 'bykind-alice@test.local'; // member, HAS a personal github → her token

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

// Stub api.github.com so the github `api` action's outbound fetch never hits the
// network; capture the Authorization header so we can tell WHICH binding's token
// was decrypted + handed to the handler (= which binding the route resolved).
const realFetch = globalThis.fetch.bind(globalThis);
let capturedAuth = '';
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.startsWith('https://api.github.com/')) {
    capturedAuth = (new Headers(init?.headers as any)).get('authorization') ?? '';
    return new Response(JSON.stringify({ total_count: 0, items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    // Idempotent fixture teardown.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_ALICE]]);

    // Seed users + human principals + workspace + memberships.
    const userIds: Record<string, string> = {};
    const principalIds: Record<string, string> = {};
    for (const email of [EMAIL_OWNER, EMAIL_ALICE]) {
      const u = await su.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active)
         VALUES ($1, $1, 'x', true) RETURNING id`,
        [email],
      );
      userIds[email] = u.rows[0]!.id;
      const p = await su.query<{ id: string }>(
        `INSERT INTO identity.principals (type, user_id, display_name)
         VALUES ('human', $1, $2)
         ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
         RETURNING id`,
        [userIds[email], email],
      );
      principalIds[email] = p.rows[0]!.id;
    }

    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'bykind-ws', $2)`,
      [WS, userIds[EMAIL_OWNER]],
    );
    for (const [email, role] of [[EMAIL_OWNER, 'owner'], [EMAIL_ALICE, 'member']] as const) {
      await su.query(
        `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
           VALUES ($1, $2, $3)
         ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
        [WS, principalIds[email], role],
      );
    }

    const { WorkspaceServiceApp } = await import('../../src/server');
    const { encryptSecret } = await import('@nomik/platform');

    // Seed TWO active github bindings of the SAME kind with DIFFERENT tokens:
    //   - workspace-shared: bound_principal_id NULL, token ghp_WORKSPACE
    //   - Alice's personal: bound_principal_id = Alice, token ghp_ALICE
    // The mig-166 active-unique index keys on (..., bound_principal_id, label)
    // NULLS NOT DISTINCT, so NULL-vs-Alice are distinct → both coexist active.
    const seedBinding = async (boundPrincipalId: string | null, token: string) => {
      const id = crypto.randomUUID();
      const keyName = `connector:github:${id}`;
      await su.query(
        `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)`,
        [WS, keyName, encryptSecret(JSON.stringify({ access_token: token }), WS), principalIds[EMAIL_OWNER]],
      );
      await su.query(
        `INSERT INTO workspace.connector_binding
           (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode, bound_principal_id)
         VALUES ($1, $2, 'github', 'active', $3, $4, 'oauth', $5)`,
        [id, WS, keyName, principalIds[EMAIL_OWNER], boundPrincipalId],
      );
      return id;
    };
    await seedBinding(null, 'ghp_WORKSPACE');
    await seedBinding(principalIds[EMAIL_ALICE], 'ghp_ALICE');
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);

    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    const dispatchByKind = (token: string) =>
      fetch(`${base}/v1/workspaces/${WS}/connectors/github/actions/api`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: { method: 'rest.search.code', params: { q: 'repo:o/r x' } } }),
      });

    const tokenForUsed = () =>
      /ghp_ALICE/.test(capturedAuth) ? 'ALICE' : /ghp_WORKSPACE/.test(capturedAuth) ? 'WORKSPACE' : `?(${capturedAuth})`;

    try {
      // ── B1 — Alice (acting=her own principal) resolves HER personal github ──
      console.log('\nB1 — by-kind dispatch as Alice → her PERSONAL binding (not the workspace one)');
      capturedAuth = '';
      let r = await dispatchByKind(mint(userIds[EMAIL_ALICE]!, EMAIL_ALICE));
      check('B1 — POST → 200', r.status === 200, await r.clone().text());
      check('B1 — Alice\'s personal token reached the handler', tokenForUsed() === 'ALICE', capturedAuth);

      // ── B2 — owner (no personal github) falls back to the WORKSPACE binding ─
      console.log('\nB2 — by-kind dispatch as a member with NO personal github → workspace-shared binding');
      capturedAuth = '';
      r = await dispatchByKind(mint(userIds[EMAIL_OWNER]!, EMAIL_OWNER));
      check('B2 — POST → 200', r.status === 200, await r.clone().text());
      check('B2 — workspace-shared token reached the handler', tokenForUsed() === 'WORKSPACE', capturedAuth);

      // ── B3 — unknown kind → 404 (byte-identical to no-binding; no enumeration) ─
      console.log('\nB3 — unknown kind → 404 binding-not-found');
      capturedAuth = '';
      r = await fetch(`${base}/v1/workspaces/${WS}/connectors/not_a_real_kind/actions/api`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mint(userIds[EMAIL_OWNER]!, EMAIL_OWNER)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: {} }),
      });
      check('B3 — POST → 404', r.status === 404, await r.clone().text());
      const b3 = (await r.json()) as { type?: string };
      check('B3 — type = binding-not-found', b3.type === 'https://api.nomik.ai/problems/binding-not-found', b3);

      // ── B4 — CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-14 — the decision ledger ──
      // The CONNECTOR_ACTION audit row for each dispatch carries WHO acted (acting_principal_id)
      // and WHOSE binding was used (bound_principal_id, NULL = workspace-shared). The audit emit is
      // fire-and-forget, so give it a beat before reading via the superuser client (bypasses RLS).
      console.log('\nB4 — audit ledger records acting + bound principal per dispatch (D-CPBH-14)');
      await new Promise((res) => setTimeout(res, 200));
      const rows = (await su.query<{ ctx: any; outcome: string }>(
        `SELECT ctx, outcome FROM workspace.workspace_audit_log
          WHERE workspace_id = $1 AND primitive = 'connector.action' ORDER BY created_at DESC LIMIT 10`,
        [WS],
      )).rows;
      const aliceRow = rows.find((x) => x.ctx?.acting_principal_id === principalIds[EMAIL_ALICE]);
      const ownerRow = rows.find((x) => x.ctx?.acting_principal_id === principalIds[EMAIL_OWNER]);
      check('B4 — Alice dispatch logged acting=Alice', !!aliceRow, rows.map((x) => x.ctx));
      check('B4 — Alice dispatch logged bound=Alice (her personal binding)', aliceRow?.ctx?.bound_principal_id === principalIds[EMAIL_ALICE], aliceRow?.ctx);
      check('B4 — owner dispatch logged acting=owner', !!ownerRow);
      check('B4 — owner dispatch logged bound=null (workspace-shared)', ownerRow?.ctx?.bound_principal_id === null, ownerRow?.ctx);
    } finally {
      server.close();
    }
  } finally {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(
      `DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
      [[EMAIL_OWNER, EMAIL_ALICE]],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_ALICE]]);
    await su.end();
    globalThis.fetch = realFetch;
  }

  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error('fatal:', e);
  process.exit(2);
});
