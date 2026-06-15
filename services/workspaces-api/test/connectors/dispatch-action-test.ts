#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE P7 — dispatchAction route integration test.
//
// The POST /v1/workspaces/:wsId/connections/:bindingId/actions/:actionName
// route (added in commit fdbe25f) is the load-bearing dispatch primitive —
// every agent tool call from mcp-agent-server's hot-load routes through it,
// AND every widget-click callback (D64) lands here too. Before this commit
// there was zero coverage on the route's own logic (auth, vault decrypt,
// connector lookup, input validation, handler invocation, error mapping,
// last_used_at stamping).
//
// Strategy: boot WorkspaceServiceApp in-process (same as connectors-test.ts),
// seed a workspace + owner + principal, write an active binding row + a
// vault row with a known-good credential, then exercise every branch via
// the github connector (its actions are already wired + tested in isolation
// at github-actions-test.ts; here we exercise the DISPATCH wrapping them).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:dispatch-action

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

const WS = '88888888-8888-4888-8888-888888888888';
const EMAIL_OWNER = 'dispatch-owner@test.local';
const EMAIL_OUTSIDER = 'dispatch-outsider@test.local';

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

// Stub github.api.com so the github.search_code action's outbound fetch
// doesn't actually hit the network. The dispatch route is what's under
// test here; the action handler logic itself is tested in github-actions-test.ts.
const realFetch = globalThis.fetch.bind(globalThis);
type StubReply = { status: number; body: unknown };
let githubStub: (url: string, init: RequestInit | undefined) => StubReply = () => ({ status: 200, body: { total_count: 0, items: [] } });
globalThis.fetch = (async (input: any, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (url.startsWith('https://api.github.com/')) {
    const { status, body } = githubStub(url, init);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    // Idempotent fixture teardown.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);

    // Seed users + owner principal + workspace + membership.
    const userIds: Record<string, string> = {};
    for (const email of [EMAIL_OWNER, EMAIL_OUTSIDER]) {
      const r = await su.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active)
         VALUES ($1, $1, 'x', true) RETURNING id`,
        [email],
      );
      userIds[email] = r.rows[0]!.id;
    }
    const principalR = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userIds[EMAIL_OWNER], EMAIL_OWNER],
    );
    const ownerPrincipalId = principalR.rows[0]!.id;

    // Bind app.current_workspace before insert so the AFTER INSERT trigger
    // seed_oracle_quota (migration 103, SECURITY DEFINER as agentworkspace_app
    // — not bypassrls under CI's D50 lockdown) passes the FORCE-RLS insert
    // policy on workspace.oracle_quota.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'dispatch-ws', $2)`,
      [WS, userIds[EMAIL_OWNER]],
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, ownerPrincipalId],
    );

    const tokenOwner = mint(userIds[EMAIL_OWNER]!, EMAIL_OWNER);
    const tokenOutsider = mint(userIds[EMAIL_OUTSIDER]!, EMAIL_OUTSIDER);

    // Boot the app + register a known credential in the vault for a github
    // binding so the dispatch path has something real to decrypt.
    const { WorkspaceServiceApp } = await import('../../src/server');
    const { encryptSecret } = await import('@nomik/platform');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Seed a github binding directly (active, with a vault row holding the
    // OAuth token shape `{ access_token, ... }`). The credentialsVaultRef
    // is the key_name pattern the controller uses.
    const bindingId = crypto.randomUUID();
    const keyName = `connector:github:${bindingId}`;
    const cred = JSON.stringify({ access_token: 'ghp_test_dispatch_token' });
    const ciphertext = encryptSecret(cred, WS);
    await su.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
       VALUES ($1, $2, $3, $4)`,
      [WS, keyName, ciphertext, ownerPrincipalId],
    );
    await su.query(
      `INSERT INTO workspace.connector_binding (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode)
       VALUES ($1, $2, 'github', 'active', $3, $4, 'oauth')`,
      [bindingId, WS, keyName, ownerPrincipalId],
    );

    const req = async (token: string | null, method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });

    try {
      // ── D1 — happy path: dispatch github.search_code with valid input ────
      console.log('\nD1 — happy path: github.search_code dispatches + decrypts vault + handler runs');
      let capturedUrl = '';
      let capturedAuth = '';
      githubStub = (url, init) => {
        capturedUrl = url;
        capturedAuth = (new Headers(init?.headers as any)).get('authorization') ?? '';
        return {
          status: 200,
          body: {
            total_count: 1,
            items: [{ name: 'foo.ts', path: 'src/foo.ts', html_url: 'https://github.com/o/r/blob/main/src/foo.ts', repository: { full_name: 'o/r' } }],
          },
        };
      };
      let r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'repo:o/r useEffect' } } });
      check('D1 — POST → 200', r.status === 200, await r.clone().text());
      const d1Body = (await r.json()) as { data?: { data?: { totalCount: number; items: unknown[] }; widget?: { schema: string } } };
      check('D1 — handler returned data + widget', !!d1Body.data?.data && !!d1Body.data?.widget);
      check('D1 — outbound URL hit github search/code', capturedUrl.includes('/search/code'));
      // Octokit defaults to `token <PAT>` (not `Bearer`) per GitHub's classic
      // PAT auth header convention — matches the May 24 SDK-passthrough
      // refactor's switch to @octokit/rest.
      check('D1 — decrypted token reached the handler',
        capturedAuth === 'token ghp_test_dispatch_token' || capturedAuth === 'Bearer ghp_test_dispatch_token');
      check('D1 — widget schema is nomik.widget.v1', d1Body.data?.widget?.schema === 'nomik.widget.v1');

      // last_used_at should be stamped (non-blocking; small delay tolerated).
      await new Promise((res) => setTimeout(res, 100));
      const stamped = (await su.query<{ last_used_at: Date | null }>(
        `SELECT last_used_at FROM workspace.connector_binding WHERE id = $1`, [bindingId],
      )).rows[0]?.last_used_at;
      check('D1 — last_used_at stamped', stamped instanceof Date);

      // ── D2 — invalid input (zod parse fails) → 400 ───────────────────────
      console.log('\nD2 — invalid input → 400 invalid-action-input');
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { input: { /* missing required `method` */ } });
      check('D2 — POST → 400', r.status === 400);
      const d2Body = (await r.json()) as { type?: string };
      check('D2 — error type = invalid-action-input', d2Body.type === 'https://api.nomik.ai/problems/invalid-action-input');

      // ── D3 — unknown action name → 404 ────────────────────────────────────
      console.log('\nD3 — unknown action → 404 unknown-action');
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/not_an_action`,
        { input: {} });
      check('D3 — POST → 404', r.status === 404);
      const d3Body = (await r.json()) as { type?: string };
      check('D3 — error type = unknown-action', d3Body.type === 'https://api.nomik.ai/problems/unknown-action');

      // ── D4 — invalid bindingId → 404 binding-not-found ────────────────────
      console.log('\nD4 — bad binding id → 404 binding-not-found');
      const fakeBinding = crypto.randomUUID();
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${fakeBinding}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'x' } } });
      check('D4 — POST → 404', r.status === 404);
      const d4Body = (await r.json()) as { type?: string };
      check('D4 — error type = binding-not-found', d4Body.type === 'https://api.nomik.ai/problems/binding-not-found');

      // ── D5 — handler throws (provider 5xx) → 502 external-error ──────────
      console.log('\nD5 — provider 5xx → 502 external-error');
      githubStub = () => ({ status: 503, body: { message: 'service unavailable' } });
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'repo:o/r x' } } });
      const d5Text = await r.clone().text();
      check('D5 — POST → 502', r.status === 502, d5Text);
      const d5Body = (await r.json()) as { type?: string; detail?: string };
      check('D5 — error type = external-error', d5Body.type === 'https://api.nomik.ai/problems/external-error');
      // Octokit's @octokit/rest unwraps the response body's `message` field
      // into the thrown Error.message ("service unavailable"). The dispatcher
      // surfaces that as the user-facing detail (URL path stripped for
      // security). Accept either the provider message or a status indicator.
      check('D5 — provider error surfaced in detail',
        !!d5Body.detail && (/service unavailable/i.test(d5Body.detail) || /503/.test(d5Body.detail) || /provider/i.test(d5Body.detail)),
        d5Text);

      // ── D6 — unauthenticated → 401 ───────────────────────────────────────
      console.log('\nD6 — no auth → 401');
      r = await req(null, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'x' } } });
      check('D6 — POST → 401', r.status === 401);

      // ── D7 — outsider (valid JWT, non-member) → 403 ──────────────────────
      console.log('\nD7 — outsider → 403');
      r = await req(tokenOutsider, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'x' } } });
      check('D7 — outsider POST → 403', r.status === 403);

      // ── D8 — revoked binding → 410 connection-not-active ─────────────────
      console.log('\nD8 — revoked binding → 410 connection-not-active');
      // Insert a SECOND binding in revoked state so we can dispatch against
      // it (the active uniqueness index doesn't restrict revoked rows).
      const revokedId = crypto.randomUUID();
      const revokedKey = `connector:github:${revokedId}`;
      await su.query(
        `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)`,
        [WS, revokedKey, encryptSecret(cred, WS), ownerPrincipalId],
      );
      await su.query(
        `INSERT INTO workspace.connector_binding (id, workspace_id, kind, status, credentials_vault_ref, created_by_principal_id, auth_mode)
         VALUES ($1, $2, 'github', 'revoked', $3, $4, 'oauth')`,
        [revokedId, WS, revokedKey, ownerPrincipalId],
      );
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${revokedId}/actions/api`,
        { input: { method: 'rest.search.code', params: { q: 'x' } } });
      check('D8 — POST → 410', r.status === 410);
      const d8Body = (await r.json()) as { type?: string };
      check('D8 — error type = connection-not-active', d8Body.type === 'https://api.nomik.ai/problems/connection-not-active');

      // ── D9 — raw body without `input` wrapper also accepted ──────────────
      // The controller normalizes `{ input: {...} }` AND `{...}` both — useful
      // for curl debugging since the MCP dispatcher sends `{ input }`.
      console.log('\nD9 — raw body without `input` wrapper still works');
      githubStub = () => ({ status: 200, body: { total_count: 0, items: [] } });
      r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/connections/${bindingId}/actions/api`,
        { method: 'rest.search.code', params: { q: 'repo:o/r raw-shape' } });
      check('D9 — raw-body POST → 200', r.status === 200, await r.clone().text());
    } finally {
      server.close();
    }
  } finally {
    // Teardown — delete by workspace + email cascade. We use the email-based
    // join to look up principals/users so the local variable's scope doesn't
    // matter (the seed-time `userIds` map is inside the inner try and we
    // want to leak no fixture rows regardless of which branch failed).
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(
      `DELETE FROM identity.principals
       WHERE user_id IN (SELECT id FROM auth.users WHERE email = ANY($1))`,
      [[EMAIL_OWNER, EMAIL_OUTSIDER]],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);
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
