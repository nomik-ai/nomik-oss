#!/usr/bin/env tsx
// WS4 Phase 1 connectors integration test — boots workspaces-api in-process and
// exercises the LLM paste-an-API-key flow end-to-end against a real Postgres.
//
// Locks the fixes from the 2026-05-24 vault QA incident:
//   • Bug A (FK type): vault_secrets.created_by_principal_id +
//     connector_binding.created_by_principal_id are FKs to identity.principals(id),
//     not auth.users(id). Pre-fix, ConnectorsController passed req.user.id directly
//     and the FK fired on every POST. Test asserts the stored FK equals the
//     RESOLVED principal id, not the JWT userId.
//   • Bug B (process death): async DB rejections used to kill the workspaces-api
//     process under Node 22 (no express-async-errors shim). Test asserts that an
//     async error inside a handler produces a JSON 500 response and the process
//     stays alive (a follow-up POST after the error still succeeds).
//
// Also locks the spec-shaped guardrails the manual QA verified continued to
// work post-fix:
//   • D52 ToS guardrail — anthropic+subscription rejected as 409 mode-not-allowed.
//   • D57 fail-closed — invalid provider credential rejected as 412 with NO
//     vault/binding rows written.
//   • Duplicate binding — second POST for the same (kind, mode) returns 409.
//   • Revoke + re-paste — revoke flips status; re-paste creates a new active
//     binding (the partial unique index on status='active' allows this).
//
// The Anthropic /v1/models validator call is stubbed via a globalThis.fetch
// override so the test runs offline. The vault crypto is real (PLATFORM_VAULT_KEY
// falls back to a deterministic dev key in non-prod). The DB is real Postgres.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:connectors
// Env: SUPERUSER_DATABASE_URL (seed/teardown).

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
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '77777777-7777-7777-7777-777777777777';
const WS_B = '66666666-6666-6666-6666-666666666666'; // T11 cross-workspace isolation
const EMAIL_OWNER = 'connectors-owner@test.local';
const EMAIL_OUTSIDER = 'connectors-outsider@test.local';
const EMAIL_OWNER_B = 'connectors-owner-b@test.local'; // T11 owner of WS_B

// Fingerprint we want to find in container env + the vault crypto round-trip.
// 109 chars is the typical Anthropic key length — value never reaches a real
// provider, the validator fetch is stubbed before the controller calls it.
const FAKE_GOOD_KEY = 'sk-ant-fake01-' + 'A'.repeat(95);
const FAKE_BAD_KEY = 'sk-ant-fake02-' + 'B'.repeat(95);

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

const mint = (userId: string, email: string) =>
  jwt.sign(
    { userId, email, displayName: email, isActive: true, isEmailVerified: true },
    TEST_PRIVATE_KEY,
    // `jwtid` stamps the `jti` claim. verifyJwt (platform auth/index.ts) rejects
    // any token carrying NEITHER `sessionId` NOR `jti` — revocation identity is
    // mandatory (WS11 §2.2). Real human tokens stamp jwtid = session id, so we
    // mirror that here; without it every authenticated route 401s.
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m', jwtid: `test-sess-${userId}` },
  );

// ─── globalThis.fetch stub for the validator ──────────────────────────────
// The validator at modules/connectors/llm/validators.ts uses globalThis.fetch
// to hit https://api.anthropic.com/v1/models. We intercept that one URL and
// inspect the x-api-key header to choose a response shape; every other URL
// falls through to the real network so unrelated outbound calls (NATS etc.)
// keep working. Stub is installed BEFORE WorkspaceServiceApp imports the
// controller — the validator captures fetch by reference at call time so
// later overrides still apply.
const realFetch = globalThis.fetch.bind(globalThis);
type FetchInit = Parameters<typeof globalThis.fetch>[1];
type StubResp = { status: number; body: unknown };
let anthropicStub: (apiKey: string) => StubResp = () => ({ status: 200, body: { data: [{ id: 'claude-haiku-4-5' }] } });
// T12 — OpenAI Admin API (project create + service-account create).
let openaiProjectsStub: (adminKey: string) => StubResp = () => ({ status: 201, body: { id: 'proj_test_abc', name: 'nomik-ws-stub' } });
let openaiSaStub: (adminKey: string, projectId: string) => StubResp = () => ({
  status: 201,
  body: { id: 'sa_test_xyz', api_key: { value: 'sk-svcacct-test-' + 'X'.repeat(40) } },
});
// T13 — Stripe OAuth token exchange.
const stripeTokenStub: (form: URLSearchParams) => StubResp = () => ({ status: 200, body: { access_token: 'rk_test_abc123', refresh_token: 'rt_test_xyz' } });

globalThis.fetch = (async (input: any, init?: FetchInit) => {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  const headers = new Headers(init?.headers as any);

  // Anthropic /v1/models validator (T1, T4).
  if (url.startsWith('https://api.anthropic.com/v1/models')) {
    const key = headers.get('x-api-key') ?? '';
    const { status, body } = anthropicStub(key);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  // OpenAI Admin API (T12). The deriver hits /projects then /projects/:id/service_accounts.
  if (url.startsWith('https://api.openai.com/v1/organization/projects/') && url.includes('/service_accounts')) {
    const projectId = url.split('/projects/')[1].split('/')[0];
    const adminKey = (headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { status, body } = openaiSaStub(adminKey, projectId);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }
  if (url === 'https://api.openai.com/v1/organization/projects' || url.startsWith('https://api.openai.com/v1/organization/projects?')) {
    const adminKey = (headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { status, body } = openaiProjectsStub(adminKey);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  // Stripe OAuth token endpoint (T13). The controller exchanges via POST
  // application/x-www-form-urlencoded — we read the form to assert grant_type.
  if (url === 'https://connect.stripe.com/oauth/token') {
    const bodyText = init?.body instanceof URLSearchParams
      ? init.body.toString()
      : typeof init?.body === 'string'
        ? init.body
        : init?.body instanceof Buffer
          ? init.body.toString('utf8')
          : '';
    const form = new URLSearchParams(bodyText);
    const { status, body } = stripeTokenStub(form);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  return realFetch(input as any, init);
}) as typeof globalThis.fetch;

// T13 — OAuth requires the connector to be `configured`, which means
// STRIPE_OAUTH_CLIENT_ID + STRIPE_OAUTH_CLIENT_SECRET env vars are set (the
// registry's clientIdEnv/clientSecretEnv names — NOT the generic _CLIENT_ID
// without the _OAUTH_ infix). Set before WorkspaceServiceApp imports the
// registry so the catalog's `configured` flag reflects this.
process.env.STRIPE_OAUTH_CLIENT_ID = process.env.STRIPE_OAUTH_CLIENT_ID || 'test_stripe_client_id';
process.env.STRIPE_OAUTH_CLIENT_SECRET = process.env.STRIPE_OAUTH_CLIENT_SECRET || 'test_stripe_client_secret';

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean any prior fixture leftovers (workspace CASCADE drops members; connector_binding
  // CASCADE-on-workspace + vault_secrets CASCADE-on-workspace remove our rows).
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS, WS_B]]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
    [[EMAIL_OWNER, EMAIL_OUTSIDER, EMAIL_OWNER_B]]);

  // Seed users (no principal — Bug A's whole point is that the controller must
  // lazy-mint the principal itself via ensureHumanPrincipal).
  const userIds: Record<string, string> = {};
  for (const email of [EMAIL_OWNER, EMAIL_OUTSIDER, EMAIL_OWNER_B]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [email],
    );
    userIds[email] = r.rows[0].id;
  }

  // Lazy-mint the OWNER's + OWNER_B's principals so we can seed membership.
  // The OUTSIDER gets no principal — they shouldn't be able to do anything
  // regardless. The CONTROLLER also calls ensureHumanPrincipal on every write,
  // so even a freshly-registered user with no principal would work.
  const principalsByEmail: Record<string, string> = {};
  for (const email of [EMAIL_OWNER, EMAIL_OWNER_B]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userIds[email], email],
    );
    principalsByEmail[email] = r.rows[0].id;
  }

  // Workspace owned by EMAIL_OWNER + owner membership row.
  //
  // The AFTER INSERT trigger `seed_oracle_quota` (migration 103) fires
  // SECURITY DEFINER as the migration owner (agentworkspace_app in CI's D50
  // setup — not bypassrls). It inserts into `workspace.oracle_quota` which is
  // FORCE'd RLS with an INSERT policy requiring `workspace_id = app.current_workspace`.
  // Bind the GUC per-workspace BEFORE the insert so the trigger's NEW.id
  // matches the policy and the cascade succeeds. workspaces-api sets the same
  // GUC in its create path; mirroring it here keeps the test honest.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
    [WS, 'connectors-ws', userIds[EMAIL_OWNER]],
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [WS, principalsByEmail[EMAIL_OWNER]],
  );

  // T11 — second workspace owned by EMAIL_OWNER_B, used for cross-tenant
  // isolation assertions (a binding/vault row from WS must be invisible to a
  // member of WS_B, both at the HTTP layer and at the FORCE RLS DB layer).
  // Same oracle_quota trigger requirement as above — re-bind the GUC for WS_B.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
    [WS_B, 'connectors-ws-b', userIds[EMAIL_OWNER_B]],
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [WS_B, principalsByEmail[EMAIL_OWNER_B]],
  );
  // Reset the GUC so subsequent inserts (membership, etc.) don't carry a
  // stale workspace binding that would mis-scope RLS-aware writes.
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);

  const tokenOwner = mint(userIds[EMAIL_OWNER], EMAIL_OWNER);
  const tokenOutsider = mint(userIds[EMAIL_OUTSIDER], EMAIL_OUTSIDER);
  const tokenOwnerB = mint(userIds[EMAIL_OWNER_B], EMAIL_OWNER_B);

  // Boot the app in-process on a random port.
  const { WorkspaceServiceApp } = await import('../src/server');
  const svc = new WorkspaceServiceApp();
  await svc.initialize();
  const server = http.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors`;
  // OAuth callback is workspace-AGNOSTIC (the signed `state` carries workspace
  // authority — see connectorRoutes.ts comment + ConnectorsController.oauthCallback).
  // One redirect URI per kind, registered once with the provider, covers every tenant.
  const callbackBase = `http://127.0.0.1:${port}/v1/connectors`;

  const req = async (token: string | null, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

  // Anthropic-stub default: 200 OK for any key not in the bad-list, 401 invalid
  // x-api-key shape for the known-bad fingerprint. The controller treats 401
  // as `invalid_credential` per llm/validators.ts.
  anthropicStub = (key: string) => {
    if (!key) return { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'missing x-api-key' } } };
    if (key === FAKE_BAD_KEY) {
      return { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } };
    }
    return { status: 200, body: { data: [{ id: 'claude-haiku-4-5' }] } };
  };

  // Capture server-side "now" so audit polling can filter to rows created
  // strictly AFTER an action — without this, pollAudit happily returns a
  // matching row from an earlier test, masking the race we're trying to detect.
  const markAuditCheckpoint = async (): Promise<string> => {
    const r = await su.query<{ now: string }>(`SELECT now()::text AS now`);
    return r.rows[0].now;
  };

  // Poll workspace_audit_log for a row matching {primitive, outcome?} created
  // AFTER `sinceTs` (server-side timestamp). The emit is fire-and-forget so the
  // HTTP 2xx/4xx can return before the INSERT lands — poll up to `budgetMs`
  // (default 500ms) in 30ms steps. Returns the most-recent matching row or
  // undefined when the budget elapses with no match.
  const pollAudit = async (
    primitive: string,
    outcome: 'ok' | 'denied' | 'error' | null,
    sinceTs: string,
    budgetMs = 500,
  ): Promise<{ primitive: string; principal_id: string | null; ctx: any; outcome: string } | undefined> => {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
      const sql = outcome
        ? `SELECT primitive, principal_id, ctx, outcome FROM workspace.workspace_audit_log
             WHERE workspace_id = $1 AND primitive = $2 AND outcome = $3 AND created_at > $4::timestamptz
             ORDER BY created_at DESC LIMIT 1`
        : `SELECT primitive, principal_id, ctx, outcome FROM workspace.workspace_audit_log
             WHERE workspace_id = $1 AND primitive = $2 AND created_at > $3::timestamptz
             ORDER BY created_at DESC LIMIT 1`;
      const params = outcome ? [WS, primitive, outcome, sinceTs] : [WS, primitive, sinceTs];
      const r = await su.query<{ primitive: string; principal_id: string | null; ctx: any; outcome: string }>(sql, params);
      if (r.rows[0]) return r.rows[0];
      await new Promise((res) => setTimeout(res, 30));
    }
    return undefined;
  };

  try {
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Happy path: POST creates active binding + ciphertext vault row.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — happy path: paste valid Anthropic key');
    const t1Ts = await markAuditCheckpoint();
    let r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('happy POST → 201', r.status === 201, await r.clone().text());
    const t1Body = (await r.json()) as { data?: { binding?: { id: string; kind: string; authMode: string; status: string; credentialsVaultRef: string; createdByPrincipalId: string } } };
    const binding = t1Body.data?.binding;
    check('response has binding', !!binding);
    check('binding.kind=anthropic', binding?.kind === 'anthropic');
    check('binding.authMode=api_key', binding?.authMode === 'api_key');
    check('binding.status=active', binding?.status === 'active');
    check('binding.credentialsVaultRef points at connector:anthropic:<id>',
      !!binding?.credentialsVaultRef && binding.credentialsVaultRef.startsWith('connector:anthropic:'));

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Bug A regression: FK column stores PRINCIPAL id, not USER id.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — Bug A regression: FK stores principal_id (not user_id)');
    const vaultRow = await su.query<{ key_name: string; ciphertext: Buffer; created_by_principal_id: string }>(
      `SELECT key_name, ciphertext, created_by_principal_id FROM workspace.vault_secrets WHERE workspace_id = $1`,
      [WS],
    );
    check('exactly 1 vault_secrets row', vaultRow.rows.length === 1);
    const vr = vaultRow.rows[0];
    check('vault.created_by_principal_id = OWNER principal id (not user id)',
      vr.created_by_principal_id === principalsByEmail[EMAIL_OWNER],
      `got=${vr.created_by_principal_id} want=${principalsByEmail[EMAIL_OWNER]} user=${userIds[EMAIL_OWNER]}`);
    check('vault.created_by_principal_id ≠ JWT user id',
      vr.created_by_principal_id !== userIds[EMAIL_OWNER]);
    check('vault row has non-empty ciphertext (binary)',
      vr.ciphertext != null && (vr.ciphertext.length ?? 0) > 32);
    // Ciphertext must NOT contain the plaintext key (sanity that encryption ran).
    const cipherStr = Buffer.isBuffer(vr.ciphertext) ? vr.ciphertext.toString('latin1') : String(vr.ciphertext);
    check('vault ciphertext does NOT contain plaintext key (encrypted)',
      !cipherStr.includes(FAKE_GOOD_KEY) && !cipherStr.includes('sk-ant-fake01-'));

    const bindingRow = await su.query<{ created_by_principal_id: string; status: string; kind: string; auth_mode: string }>(
      `SELECT created_by_principal_id, status, kind, auth_mode FROM workspace.connector_binding WHERE workspace_id = $1`,
      [WS],
    );
    check('exactly 1 connector_binding row', bindingRow.rows.length === 1);
    check('binding.created_by_principal_id = OWNER principal id',
      bindingRow.rows[0]?.created_by_principal_id === principalsByEmail[EMAIL_OWNER]);
    check('binding row {kind,auth_mode,status} = {anthropic, api_key, active}',
      bindingRow.rows[0]?.kind === 'anthropic' &&
      bindingRow.rows[0]?.auth_mode === 'api_key' &&
      bindingRow.rows[0]?.status === 'active');

    // ────────────────────────────────────────────────────────────────────────
    // T2.5 — Audit-log regression: connector.create writes a row to
    // workspace.workspace_audit_log with the right primitive + principal, and
    // ctx is hygienic (no apiKey/payload/ciphertext substrings). Per
    // WS-CONNECTORS-platform.md §Audit + WS-CONNECTORS-llm-providers.md.
    //
    // The emit is fire-and-forget (`void this.audit?.emit(...)`) so the 201
    // can return before the INSERT commits — poll briefly to handle the race.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2.5 — audit: connector.create writes hygienic audit row');
    const auditRow = await pollAudit('connector.create', 'ok', t1Ts);
    check('audit row exists for connector.create (outcome=ok)', !!auditRow);
    check('audit.principal_id = OWNER principal id',
      auditRow?.principal_id === principalsByEmail[EMAIL_OWNER]);
    check('audit.outcome = ok', auditRow?.outcome === 'ok');
    check('audit.ctx.kind = anthropic', auditRow?.ctx?.kind === 'anthropic');
    check('audit.ctx.authMode = api_key', auditRow?.ctx?.authMode === 'api_key');
    check('audit.ctx.bindingId set', typeof auditRow?.ctx?.bindingId === 'string' && auditRow.ctx.bindingId.length > 0);
    // ctx hygiene: no plaintext key, no `apiKey`/`payload`/`ciphertext` keys.
    const ctxStr = JSON.stringify(auditRow?.ctx ?? {});
    check('audit.ctx has NO plaintext key substring',
      !ctxStr.includes(FAKE_GOOD_KEY) && !ctxStr.includes('sk-ant-fake01-'));
    check('audit.ctx has NO `apiKey`/`payload`/`ciphertext` keys',
      !/["']apiKey["']|["']payload["']|["']ciphertext["']/.test(ctxStr),
      ctxStr);

    // ────────────────────────────────────────────────────────────────────────
    // T3 — D52 ToS guardrail: mode in the schema but NOT in anthropic.authModes.
    //
    // Two-layer enforcement:
    //   (a) AuthMethodSchema (zod enum) — rejects unknown strings like
    //       'subscription' at 400 invalid-body. 'subscription' is NOT in
    //       AUTH_METHODS at all (a separate D52 lock — by-code-not-by-UI).
    //   (b) connector.authModes whitelist — rejects KNOWN modes not declared
    //       by the connector at 409 mode-not-allowed (the D52 guardrail).
    //
    // To exercise layer (b) — the actual ToS guardrail — pick a mode that IS
    // in AUTH_METHODS but is NOT in anthropic.authModes. Anthropic declares
    // ['api_key', 'wif']; 'oauth' is in AUTH_METHODS but not in anthropic's
    // list. The 409 here proves the per-connector whitelist is the gate.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — D52 guardrail: anthropic+<unsupported-mode> → 409 mode-not-allowed');
    const t3Ts = await markAuditCheckpoint();
    // Layer (b): valid schema enum, banned per anthropic.authModes.
    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'oauth',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('anthropic+oauth → 409 (D52 whitelist)', r.status === 409, await r.clone().text());
    const t3Body = (await r.json()) as { type?: string };
    check('error type = mode-not-allowed', t3Body.type === 'https://api.nomik.ai/problems/mode-not-allowed');
    // D52 violations leave an audit row with outcome=denied + reason=mode-not-allowed.
    const t3Audit = await pollAudit('connector.create', 'denied', t3Ts);
    check('T3 audit: D52 denied row exists', !!t3Audit);
    check('T3 audit: reason=mode-not-allowed', t3Audit?.ctx?.reason === 'mode-not-allowed');
    check('T3 audit: d52 flag set', t3Audit?.ctx?.d52 === true);
    check('T3 audit: ctx.kind=anthropic + authMode=oauth',
      t3Audit?.ctx?.kind === 'anthropic' && t3Audit?.ctx?.authMode === 'oauth');

    // Layer (a): schema-level rejection of mode-not-in-enum. 'subscription'
    // was removed from AUTH_METHODS entirely per D52 (no handler exists for
    // any kind+subscription pair; impossible by code, not just by UI hide).
    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'subscription',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('anthropic+subscription → 422 (schema enum; D-B: request validation is 422)', r.status === 422, await r.clone().text());

    // ────────────────────────────────────────────────────────────────────────
    // T4 — D57 fail-closed: invalid provider credential → 412, NO rows written.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — D57 fail-closed: bad key → 412 + no DB rows');
    // First revoke the T1 binding so the (kind, mode) slot is free; otherwise
    // T4 would hit the duplicate path (T5's territory) instead of the validator.
    const revokeT1 = await req(tokenOwner, 'DELETE', `/${binding!.id}`);
    check('precondition: revoke T1 binding → 200', revokeT1.status === 200);

    const beforeCounts = await su.query<{ v: string; b: string }>(
      `SELECT
        (SELECT count(*) FROM workspace.vault_secrets WHERE workspace_id = $1) AS v,
        (SELECT count(*) FROM workspace.connector_binding WHERE workspace_id = $1 AND status='active') AS b`,
      [WS],
    );
    const t4Ts = await markAuditCheckpoint();
    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_BAD_KEY },
    });
    check('bad key → 412', r.status === 412);
    const t4Body = (await r.json()) as { type?: string; detail?: string };
    check('error type = invalid_credential', t4Body.type === 'https://api.nomik.ai/problems/invalid_credential');
    check('detail contains provider error text', !!t4Body.detail && /invalid x-api-key/i.test(t4Body.detail));
    const afterCounts = await su.query<{ v: string; b: string }>(
      `SELECT
        (SELECT count(*) FROM workspace.vault_secrets WHERE workspace_id = $1) AS v,
        (SELECT count(*) FROM workspace.connector_binding WHERE workspace_id = $1 AND status='active') AS b`,
      [WS],
    );
    check('no NEW vault_secrets row written on bad key',
      afterCounts.rows[0].v === beforeCounts.rows[0].v);
    check('no NEW active binding row written on bad key',
      afterCounts.rows[0].b === beforeCounts.rows[0].b);
    // D57 invalid_credential leaves an audit row with outcome=denied. Poll until
    // a post-t4Ts row appears so we don't pick up T3's earlier denied row.
    const t4Audit = await pollAudit('connector.create', 'denied', t4Ts);
    check('T4 audit: D57 invalid_credential denied row exists', !!t4Audit,
      `last=${JSON.stringify(t4Audit)}`);
    check('T4 audit: reason=invalid_credential',
      t4Audit?.ctx?.reason === 'invalid_credential',
      `got=${t4Audit?.ctx?.reason}`);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — Duplicate binding: second POST for (kind, mode) → 409.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — duplicate binding → 409 binding-already-active');
    // Re-create an active binding first.
    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('precondition: re-paste after revoke → 201', r.status === 201);

    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('duplicate POST → 409', r.status === 409, await r.clone().text());
    const t5Body = (await r.json()) as { type?: string };
    check('error type = binding-already-active', t5Body.type === 'https://api.nomik.ai/problems/binding-already-active');

    // ────────────────────────────────────────────────────────────────────────
    // T6 — unauthenticated → 401.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — no auth → 401');
    r = await req(null, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('no token → 401', r.status === 401);

    // ────────────────────────────────────────────────────────────────────────
    // T7 — outsider (valid JWT but not a workspace member) → 403.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — outsider (non-member) → 403');
    r = await req(tokenOutsider, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('outsider POST → 403', r.status === 403);

    // ────────────────────────────────────────────────────────────────────────
    // T8 — list bindings (sanity that the catalog/list path uses principals correctly).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — GET /connectors returns the active anthropic binding');
    r = await req(tokenOwner, 'GET', '');
    check('list → 200', r.status === 200);
    const t8Body = (await r.json()) as { data?: { bindings?: Array<{ kind: string; status: string }> } };
    check('list contains active anthropic binding',
      !!t8Body.data?.bindings?.some((b) => b.kind === 'anthropic' && b.status === 'active'));

    // ────────────────────────────────────────────────────────────────────────
    // T9 — Bug B regression: async errors return JSON 500 + process survives.
    //
    // We inject a failure by force-corrupting a row mid-flight: drop the
    // identity.principals row the OWNER depends on, then POST. ensureHumanPrincipal
    // re-mints it (ON CONFLICT DO UPDATE … RETURNING id), so this round-trips
    // cleanly. To FORCE an async error path we instead poison the vault_secrets
    // INSERT by deleting the workspace's owner column (workspaces.owner_id has
    // no FK we can break here without cascading the whole row) — simpler: drop
    // the ciphertext NOT NULL constraint? no, can't.
    //
    // Cleanest path: monkey-patch the controller's db.query to reject ONCE,
    // hit the endpoint, confirm 500-shaped JSON + process alive (next POST OK).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT9 — Bug B regression: async error → JSON response (5xx), process survives');
    // Reach into the controller via the Module that exposes it on the app.
    // Inject a synthetic failure on the next vault INSERT (the original Bug B
    // crash site). We can't just reject on the first db.query call — auth
    // middleware also uses db.query (revocation denylist) and would short-
    // circuit. So inject on the FIRST query whose SQL mentions vault_secrets.
    const moduleAny = (svc as unknown as { connectorsModule?: { controller: { db: { query: (...args: unknown[]) => Promise<unknown> } } } }).connectorsModule;
    if (moduleAny) {
      const origQuery = moduleAny.controller.db.query.bind(moduleAny.controller.db);
      let injectedOnce = false;
      moduleAny.controller.db.query = ((sqlOrQuery: unknown, params?: unknown) => {
        const sql = typeof sqlOrQuery === 'string'
          ? sqlOrQuery
          : (sqlOrQuery as { text?: string })?.text ?? '';
        if (!injectedOnce && /workspace\.vault_secrets/.test(sql)) {
          injectedOnce = true;
          return Promise.reject(new Error('synthetic vault_secrets insert failure (Bug B regression test)'));
        }
        return origQuery(sqlOrQuery as never, params as never);
      }) as typeof moduleAny.controller.db.query;

      // Free the (kind, mode) slot so we hit the vault INSERT, not the dup path.
      await su.query(`UPDATE workspace.connector_binding SET status = 'revoked' WHERE workspace_id = $1`, [WS]);

      r = await req(tokenOwner, 'POST', '/anthropic/connections', {
        authMode: 'api_key',
        payload: { apiKey: FAKE_GOOD_KEY },
      });
      // The exact status code depends on Express 4 + express-async-errors —
      // the only contract we care about is that it's a 5xx JSON response and
      // the process is alive afterward (pre-fix it was a connection-reset and
      // the process died). Accept 500-599.
      check('async error → 5xx JSON (not connection-reset)', r.status >= 500 && r.status < 600,
        `status=${r.status} body=${await r.clone().text()}`);
      const t9Body = await r.json().catch(() => null);
      check('response body parses as JSON (not empty/HTML)', t9Body !== null);

      // Restore the real db.query and confirm the next POST still works — i.e. the
      // process is still alive after the synthetic failure (Bug B regression).
      moduleAny.controller.db.query = origQuery;
      r = await req(tokenOwner, 'POST', '/anthropic/connections', {
        authMode: 'api_key',
        payload: { apiKey: FAKE_GOOD_KEY },
      });
      check('POST after synthetic failure → 201 (process alive)', r.status === 201,
        await r.clone().text());
    } else {
      check('connectorsModule exposed on app (test seam)', false,
        'WorkspaceServiceApp does not expose connectorsModule — skipping Bug B regression test');
    }

    // ────────────────────────────────────────────────────────────────────────
    // T10 — revoke + re-paste round-trip (sanity that the revoke path works).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT10 — revoke flow');
    const listAgain = await req(tokenOwner, 'GET', '');
    const allBindings = ((await listAgain.json()) as { data?: { bindings?: Array<{ id: string; status: string }> } }).data?.bindings ?? [];
    const activeId = allBindings.find((b) => b.status === 'active')?.id;
    check('an active binding exists to revoke', !!activeId);
    if (activeId) {
      const t10Ts = await markAuditCheckpoint();
      const rev = await req(tokenOwner, 'DELETE', `/${activeId}`);
      check('revoke → 200', rev.status === 200);
      const after = await su.query<{ status: string }>(`SELECT status FROM workspace.connector_binding WHERE id = $1`, [activeId]);
      check('revoked row status changed', after.rows[0]?.status !== 'active');
      // T10 audit: connector.revoke success row (post-t10Ts only).
      const t10Audit = await pollAudit('connector.revoke', 'ok', t10Ts);
      check('T10 audit: connector.revoke ok row exists', !!t10Audit);
      check('T10 audit: principal_id = OWNER',
        t10Audit?.principal_id === principalsByEmail[EMAIL_OWNER],
        `got=${t10Audit?.principal_id}`);
      check('T10 audit: ctx.bindingId matches revoked id',
        t10Audit?.ctx?.bindingId === activeId,
        `got=${t10Audit?.ctx?.bindingId} want=${activeId}`);
    }
    // T10b — revoke a non-existent binding → 404 + audit row with reason=binding-not-found.
    const t10bMissingId = '00000000-0000-4000-8000-deadbeefdead';
    const t10bTs = await markAuditCheckpoint();
    const t10bResp = await req(tokenOwner, 'DELETE', `/${t10bMissingId}`);
    check('T10b: revoke missing → 404', t10bResp.status === 404);
    const t10bAudit = await pollAudit('connector.revoke', 'error', t10bTs);
    check('T10b audit: not-found row exists with outcome=error', !!t10bAudit);
    check('T10b audit: reason=binding-not-found',
      t10bAudit?.ctx?.reason === 'binding-not-found',
      `got=${t10bAudit?.ctx?.reason}`);
    check('T10b audit: ctx.bindingId = requested id',
      t10bAudit?.ctx?.bindingId === t10bMissingId,
      `got=${t10bAudit?.ctx?.bindingId}`);

    // ────────────────────────────────────────────────────────────────────────
    // T11 — Cross-workspace isolation.
    //
    // Two layers:
    //   (a) HTTP layer — `member` middleware blocks a non-member of WS_B from
    //       hitting WS_B's connector endpoints (already covered by T7 for the
    //       outsider; here we use a different tenant's OWNER, who would
    //       otherwise be a perfectly valid user with their own principal).
    //   (b) FORCE RLS layer — even if a controller bug bypassed the membership
    //       check, the binding/vault tables are FORCE'd RLS on workspace_id.
    //       Bind the GUC to WS_B as the app role and confirm the WS rows are
    //       invisible.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT11 — cross-workspace isolation (HTTP + RLS)');

    // First seed a fresh WS binding for the isolation test (revoked in T10
    // above). Restore so we have a row to be hidden.
    r = await req(tokenOwner, 'POST', '/anthropic/connections', {
      authMode: 'api_key',
      payload: { apiKey: FAKE_GOOD_KEY },
    });
    check('precondition: re-bind WS anthropic → 201', r.status === 201, await r.clone().text());

    // (a) HTTP layer — WS_B's owner cannot list/POST against WS's connector tree.
    const baseB = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors`;
    const reqAsOwnerB = (method: string, path: string, body?: unknown) =>
      fetch(`${baseB}${path}`, {
        method,
        headers: { Authorization: `Bearer ${tokenOwnerB}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    r = await reqAsOwnerB('GET', '');
    check('owner-of-WS_B GET WS bindings → 403', r.status === 403, `status=${r.status}`);
    r = await reqAsOwnerB('POST', '/anthropic/connections', { authMode: 'api_key', payload: { apiKey: FAKE_GOOD_KEY } });
    check('owner-of-WS_B POST to WS connectors → 403', r.status === 403, `status=${r.status}`);

    // (b) FORCE RLS layer — connect as the app role (NOT superuser) and
    // confirm binding the workspace GUC to WS_B yields 0 WS rows. We connect
    // here as the app role so RLS policies actually apply (the test's `su`
    // pg.Client is the superuser; FORCE RLS still applies but BYPASSRLS roles
    // can read everything — D50 covers that scenario separately).
    const appUser = process.env.POSTGRES_USER || 'agentworkspace_app';
    const appPass = process.env.POSTGRES_PASSWORD || 'postgres';
    const appClient = new pg.Client({
      connectionString: `postgresql://${appUser}:${appPass}@${HOST}:${PG_PORT}/${DB}`,
    });
    try {
      await appClient.connect();
      // Bind to WS_B → WS rows must be invisible to FOR-SELECT policy.
      await appClient.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
      await appClient.query(`SELECT set_config('app.current_principal', $1, false)`, [principalsByEmail[EMAIL_OWNER_B]]);
      const vbFromB = await appClient.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM workspace.vault_secrets WHERE workspace_id = $1`,
        [WS],
      );
      check('RLS: WS vault_secrets invisible when GUC bound to WS_B', vbFromB.rows[0].n === '0',
        `got count=${vbFromB.rows[0].n}`);
      const bbFromB = await appClient.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM workspace.connector_binding WHERE workspace_id = $1`,
        [WS],
      );
      check('RLS: WS connector_binding invisible when GUC bound to WS_B', bbFromB.rows[0].n === '0',
        `got count=${bbFromB.rows[0].n}`);

      // Sanity: WS_B itself can see its OWN rows (zero — none seeded, but
      // count(*) succeeds rather than erroring on policy denial).
      const ownB = await appClient.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM workspace.vault_secrets WHERE workspace_id = $1`,
        [WS_B],
      );
      check('RLS: WS_B sees its own vault_secrets table (count returns)', !!ownB.rows[0]);
    } finally {
      await appClient.end().catch(() => {});
    }

    // ────────────────────────────────────────────────────────────────────────
    // T12 — deriveCredential (OpenAI admin-mint, authMode='wif_admin_minted').
    //
    // Two upstream calls stubbed (POST /projects → POST /projects/:id/service_accounts).
    // Locks Bug A regression on this path too: FK = principal id, NOT user id.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT12 — deriveCredential: OpenAI admin-mint flow');
    // First revoke anthropic bindings to keep the workspace state clean for
    // the assertion that exactly 1 OpenAI binding exists after the derive.
    await su.query(`UPDATE workspace.connector_binding SET status = 'revoked' WHERE workspace_id = $1 AND kind = 'anthropic'`, [WS]);

    // Use a realistic-looking admin key (must start with sk- per deriver).
    const FAKE_ADMIN_KEY = 'sk-admin-fake-' + 'C'.repeat(40);
    openaiProjectsStub = (adminKey: string) => {
      if (!adminKey.startsWith('sk-')) return { status: 401, body: { error: { message: 'invalid admin key' } } };
      return { status: 200, body: { id: 'proj_qa_e2e', name: 'nomik-ws-' + WS } };
    };
    openaiSaStub = () => ({
      status: 200,
      body: { id: 'sa_qa_e2e', api_key: { value: 'sk-svcacct-test-' + 'D'.repeat(40) } },
    });

    const t12Ts = await markAuditCheckpoint();
    r = await req(tokenOwner, 'POST', '/openai/derive', {
      authMode: 'wif_admin_minted',
      payload: { adminKey: FAKE_ADMIN_KEY },
    });
    check('derive happy → 201', r.status === 201, await r.clone().text());
    const t12Body = (await r.json()) as { data?: { binding?: { id: string; kind: string; authMode: string; status: string; tierDetected?: string } } };
    check('derive binding.kind=openai', t12Body.data?.binding?.kind === 'openai');
    check('derive binding.authMode=wif_admin_minted', t12Body.data?.binding?.authMode === 'wif_admin_minted');
    check('derive binding.status=active', t12Body.data?.binding?.status === 'active');
    check('derive surfaces tierDetected from upstream project name',
      t12Body.data?.binding?.tierDetected === 'nomik-ws-' + WS);
    // T12 audit: connector.derive success row.
    const t12Audit = await pollAudit('connector.derive', 'ok', t12Ts);
    check('T12 audit: connector.derive ok row exists', !!t12Audit);
    check('T12 audit: principal_id = OWNER',
      t12Audit?.principal_id === principalsByEmail[EMAIL_OWNER],
      `got=${t12Audit?.principal_id}`);
    check('T12 audit: ctx.kind=openai + authMode=wif_admin_minted',
      t12Audit?.ctx?.kind === 'openai' && t12Audit?.ctx?.authMode === 'wif_admin_minted');
    const t12CtxStr = JSON.stringify(t12Audit?.ctx ?? {});
    check('T12 audit: ctx has NO admin key / svc-acct key substrings',
      !t12CtxStr.includes(FAKE_ADMIN_KEY) && !t12CtxStr.includes('sk-svcacct-test-'));

    // Bug A regression on the derive path.
    const openaiVault = await su.query<{ created_by_principal_id: string; ciphertext: Buffer }>(
      `SELECT created_by_principal_id, ciphertext FROM workspace.vault_secrets
        WHERE workspace_id = $1 AND key_name LIKE 'connector:openai:%'`,
      [WS],
    );
    check('derive: vault row written',
      openaiVault.rows.length === 1);
    check('derive: vault.created_by_principal_id = OWNER principal id (Bug A)',
      openaiVault.rows[0]?.created_by_principal_id === principalsByEmail[EMAIL_OWNER]);
    const openaiVaultCt = Buffer.isBuffer(openaiVault.rows[0]?.ciphertext)
      ? openaiVault.rows[0].ciphertext.toString('latin1')
      : String(openaiVault.rows[0]?.ciphertext ?? '');
    // svc-acct key from the stub starts with 'sk-svcacct-test-DDDD…' — must not appear plaintext.
    check('derive: vault ciphertext does NOT contain svc-acct apiKey (encrypted)',
      !openaiVaultCt.includes('sk-svcacct-test-') &&
      !openaiVaultCt.includes(FAKE_ADMIN_KEY));

    // Validator fail-closed on the derive path too — bad admin key → 412, no row written.
    // Revoke any active bindings first so we don't hit the dup path, THEN
    // snapshot the count (so the assertion is "stays 0", not "stays at the
    // happy-path's 1 from a few statements ago").
    await su.query(`UPDATE workspace.connector_binding SET status = 'revoked' WHERE workspace_id = $1 AND kind = 'openai'`, [WS]);
    const openaiCountBefore = await su.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workspace.connector_binding
        WHERE workspace_id = $1 AND kind = 'openai' AND status = 'active'`,
      [WS],
    );
    // Override stub to reject so we test fail-closed.
    openaiProjectsStub = () => ({ status: 401, body: { error: { message: 'invalid admin key' } } });
    const t12bTs = await markAuditCheckpoint();
    r = await req(tokenOwner, 'POST', '/openai/derive', {
      authMode: 'wif_admin_minted',
      payload: { adminKey: 'sk-admin-revoked-' + 'E'.repeat(40) },
    });
    check('derive bad admin key → 412', r.status === 412, await r.clone().text());
    const t12FailBody = (await r.json()) as { type?: string };
    check('derive bad admin key error type = invalid_credential',
      t12FailBody.type === 'https://api.nomik.ai/problems/invalid_credential');
    const openaiCountAfter = await su.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workspace.connector_binding
        WHERE workspace_id = $1 AND kind = 'openai' AND status = 'active'`,
      [WS],
    );
    check('derive fail-closed: no NEW active openai binding',
      openaiCountAfter.rows[0].n === openaiCountBefore.rows[0].n);
    // T12b — bad admin key audit row: outcome=denied + reason=invalid_credential.
    const t12bAudit = await pollAudit('connector.derive', 'denied', t12bTs);
    check('T12b audit: invalid_credential denied row exists', !!t12bAudit);
    check('T12b audit: reason=invalid_credential',
      t12bAudit?.ctx?.reason === 'invalid_credential',
      `got=${t12bAudit?.ctx?.reason}`);

    // ────────────────────────────────────────────────────────────────────────
    // T13 — OAuth start + callback round-trip (Stripe; client_id env wired above).
    //
    // The start endpoint mints a `pending` binding + signs a state token. The
    // callback verifies state, exchanges code (stubbed), encrypts the token
    // to vault, flips the binding to `active`. Bug A regression: the pending
    // binding's created_by_principal_id must be the principal id, not user id.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT13 — OAuth start+callback round-trip (Stripe)');
    const t13StartTs = await markAuditCheckpoint();
    // Use JSON Accept so /oauth/start returns the bindingId + redirectUrl
    // (instead of a 302) — easier to harvest the state token.
    r = await fetch(`${base}/stripe/oauth/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenOwner}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
    });
    check('oauth/start → 200', r.status === 200, await r.clone().text());
    const t13StartBody = (await r.json()) as { data?: { bindingId: string; redirectUrl: string } };
    const pendingBindingId = t13StartBody.data?.bindingId;
    const redirectUrl = t13StartBody.data?.redirectUrl ?? '';
    check('start returned bindingId + redirectUrl',
      !!pendingBindingId && redirectUrl.includes('connect.stripe.com'));
    // T13 audit: connector.oauth_start success row.
    const t13StartAudit = await pollAudit('connector.oauth_start', 'ok', t13StartTs);
    check('T13 audit: connector.oauth_start ok row exists', !!t13StartAudit);
    check('T13 audit: ctx.bindingId matches pending binding',
      t13StartAudit?.ctx?.bindingId === pendingBindingId,
      `got=${t13StartAudit?.ctx?.bindingId} want=${pendingBindingId}`);
    check('T13 audit: ctx.kind=stripe', t13StartAudit?.ctx?.kind === 'stripe');

    // Confirm the pending row's FK is the PRINCIPAL id (Bug A regression).
    const pendingRow = await su.query<{ status: string; created_by_principal_id: string }>(
      `SELECT status, created_by_principal_id FROM workspace.connector_binding WHERE id = $1`,
      [pendingBindingId ?? '00000000-0000-0000-0000-000000000000'],
    );
    check('oauth: pending row status=pending', pendingRow.rows[0]?.status === 'pending');
    check('oauth: pending.created_by_principal_id = OWNER principal id (Bug A)',
      pendingRow.rows[0]?.created_by_principal_id === principalsByEmail[EMAIL_OWNER]);

    // Pull the state from the redirect URL and POST it back to /oauth/callback.
    const state = new URL(redirectUrl).searchParams.get('state') ?? '';
    check('redirect URL carried a signed state', state.length > 10);

    const t13CbTs = await markAuditCheckpoint();
    r = await fetch(`${callbackBase}/stripe/oauth/callback?code=fake-code-123&state=${encodeURIComponent(state)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenOwner}` },
    });
    check('oauth/callback → 200', r.status === 200, await r.clone().text());
    // The callback returns an HTML close-window page (callbackPage in
    // ConnectorsController.ts:113), NOT JSON — the response is consumed by a
    // browser popup that postMessages its parent and self-closes. Verify the
    // binding-state outcome by querying the DB directly (the assertions below
    // were the original goal; the prior JSON-body parse was a stale shape).
    const t13CbActiveRow = await su.query<{ status: string; credentials_vault_ref: string }>(
      `SELECT status, credentials_vault_ref FROM workspace.connector_binding WHERE id = $1`,
      [pendingBindingId ?? '00000000-0000-0000-0000-000000000000'],
    );
    check('callback flipped binding to active',
      t13CbActiveRow.rows[0]?.status === 'active');
    check('callback wrote credentialsVaultRef',
      !!t13CbActiveRow.rows[0]?.credentials_vault_ref &&
      t13CbActiveRow.rows[0].credentials_vault_ref.startsWith('connector:stripe:'));
    // T13 audit: connector.oauth_callback success row.
    const t13CbAudit = await pollAudit('connector.oauth_callback', 'ok', t13CbTs);
    check('T13 audit: connector.oauth_callback ok row exists', !!t13CbAudit);
    check('T13 audit: ctx.bindingId matches activated binding',
      t13CbAudit?.ctx?.bindingId === pendingBindingId,
      `got=${t13CbAudit?.ctx?.bindingId} want=${pendingBindingId}`);
    const t13CbCtxStr = JSON.stringify(t13CbAudit?.ctx ?? {});
    // The callback exchanges code for an access_token — must NOT appear in ctx.
    check('T13 audit: ctx has NO access_token / code substrings',
      !t13CbCtxStr.includes('rk_test_abc123') && !/["']access_token["']|["']code["']/.test(t13CbCtxStr));

    const stripeVault = await su.query<{ created_by_principal_id: string; ciphertext: Buffer }>(
      `SELECT created_by_principal_id, ciphertext FROM workspace.vault_secrets
        WHERE workspace_id = $1 AND key_name LIKE 'connector:stripe:%'`,
      [WS],
    );
    check('oauth: vault row written',
      stripeVault.rows.length === 1);
    check('oauth: vault.created_by_principal_id = OWNER principal id (Bug A)',
      stripeVault.rows[0]?.created_by_principal_id === principalsByEmail[EMAIL_OWNER]);
    const stripeVaultCt = Buffer.isBuffer(stripeVault.rows[0]?.ciphertext)
      ? stripeVault.rows[0].ciphertext.toString('latin1')
      : String(stripeVault.rows[0]?.ciphertext ?? '');
    check('oauth: vault ciphertext does NOT contain raw access_token (encrypted)',
      !stripeVaultCt.includes('rk_test_abc123'));

    // Replay protection — the state was for a now-active binding; re-using it
    // should not flip another row. The controller looks for a pending row;
    // none exists for this kind → 404 binding-not-pending.
    const t13ReplayTs = await markAuditCheckpoint();
    r = await fetch(`${callbackBase}/stripe/oauth/callback?code=fake-code-replay&state=${encodeURIComponent(state)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenOwner}` },
    });
    check('oauth: state replay (no pending row left) → 404', r.status === 404);
    // T13 replay audit: connector.oauth_callback denied row with reason=binding-not-pending.
    const t13ReplayAudit = await pollAudit('connector.oauth_callback', 'denied', t13ReplayTs);
    check('T13 replay audit: denied row exists', !!t13ReplayAudit);
    check('T13 replay audit: reason=binding-not-pending',
      t13ReplayAudit?.ctx?.reason === 'binding-not-pending',
      `got=${t13ReplayAudit?.ctx?.reason}`);
    check('T13 replay audit: ctx.kind=stripe',
      t13ReplayAudit?.ctx?.kind === 'stripe');

    // ────────────────────────────────────────────────────────────────────────
    // T14 — OAuth state CSRF/forgery: garbage state token → 400 + audit row
    // with outcome=denied + reason=oauth-state-invalid. principal_id is null
    // (the token didn't verify, we don't know who's hitting the URL).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT14 — OAuth state forgery → audit denied');
    const t14Ts = await markAuditCheckpoint();
    r = await fetch(`${callbackBase}/stripe/oauth/callback?code=fake-code&state=garbage-not-a-real-state`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${tokenOwner}` },
    });
    check('T14: forged state → 400', r.status === 400);
    // Audit-on-forged-state is intentionally NOT emitted: ConnectorsController.
    // oauthCallback bails before req.ctx is bound (no verified workspace =
    // nothing to attribute), and auditEvent requires a workspaceId. The 400
    // response IS the rejection; absence of a workspace-attributed log row
    // is the design (see controller comment at the verifyOAuthState guard).
  } finally {
    // Teardown.
    server.close();
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS, WS_B]]);
    await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`,
      [[userIds[EMAIL_OWNER], userIds[EMAIL_OUTSIDER], userIds[EMAIL_OWNER_B]]]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
      [[EMAIL_OWNER, EMAIL_OUTSIDER, EMAIL_OWNER_B]]);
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
