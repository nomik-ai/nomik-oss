// WS-CONNECTORS-MARKETPLACE §9 — shared T1–T10 harness.
//
// One per-connector test file imports this and calls `runConnectorE2E(config)`
// to exercise the locked 10-block contract — happy path, FK regression,
// mode guardrail, fail-closed, duplicate, unauth, outsider, list, async-error
// survival, revoke. Mirrors the structure of the original
// services/workspaces-api/test/connectors-test.ts (Anthropic) but parametric
// so adding the next connector is a config object, not a 700-line clone.
//
// The harness is connector-agnostic: callers provide
//   - kind             — must be one of CONNECTOR_KINDS
//   - authMode         — 'api_key' | 'oauth'
//   - payloadGood      — JSON body that should succeed (api_key only)
//   - payloadBad       — JSON body that should hit the fail-closed branch
//   - validatorStub    — fetch stub that captures the validator's outbound
//                        request and replies with a canned shape
//   - bannedMode       — a mode that's in AUTH_METHODS but NOT in the
//                        connector's authModes (D52 guardrail target)
//
// Real Postgres, real vault crypto, real JWT — only the provider fetch is
// stubbed. Boots WorkspaceServiceApp in-process on a random port; tears down
// rows + auth users on exit.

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
export const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

// One harness call = one workspace UUID. We derive a stable workspace UUID
// from the kind so two harness runs (e.g. hubspot + notion) don't share a row
// if they happen to run in the same Postgres without explicit teardown.
function workspaceIdForKind(kind: string): string {
  // 16 bytes deterministically derived from `kind`; rewrite into a valid UUIDv4.
  const h = crypto.createHash('sha256').update(`connector-harness-${kind}`).digest();
  const bytes = Buffer.from(h.subarray(0, 16));
  // Set UUIDv4 + RFC4122 bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
}

// JWT mint helper — used by every per-connector test.
export function mintJwt(userId: string, email: string): string {
  return jwt.sign(
    { userId, email, displayName: email, isActive: true, isEmailVerified: true },
    TEST_PRIVATE_KEY,
    // `jwtid` stamps the `jti` claim. verifyJwt (platform auth/index.ts) rejects any token
    // carrying NEITHER `sessionId` NOR `jti` — revocation identity is mandatory (WS11 §2.2).
    // Real human tokens stamp jwtid = session id; without it every authenticated route 401s.
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m', jwtid: `test-sess-${userId}` },
  );
}

export interface FetchStub {
  /** When the validator's outbound URL begins with this prefix, the stub
   *  replies — every other URL falls through to real network. */
  urlPrefix: string;
  /** Build a (status, body) response based on the headers/body the validator
   *  sent. The harness wraps this in a global fetch override. */
  respond: (req: { headers: Headers; body: string | undefined }) => { status: number; body: unknown };
}

export interface ConnectorE2EConfig {
  /** Connector kind under test. Must match CONNECTOR_KINDS. */
  kind: string;
  /** Auth mode under test. v1 supports 'api_key' end-to-end via this harness;
   *  'oauth' mode tests use a dedicated OAuth harness fork that stubs the
   *  callback (TBD — phase-2 of this same workstream). */
  authMode: 'api_key';
  /** Connection payload that the validator stub will accept (returns 2xx). */
  payloadGood: Record<string, unknown>;
  /** Connection payload that the validator stub will reject (returns non-2xx).
   *  Drives the T4 fail-closed scenario. */
  payloadBad: Record<string, unknown>;
  /** Stubs the provider's validator URL — see FetchStub. */
  validatorStub: FetchStub;
  /** A mode that is in AUTH_METHODS but NOT in this connector's authModes.
   *  Drives the T3 guardrail. For api-key-only connectors (twilio/vapi),
   *  'oauth' is a clean choice. For oauth-only marketplace connectors,
   *  'api_key' would be the choice (but those go through the OAuth harness). */
  bannedMode: string;
}

// Per-test row counters used in T4 fail-closed assertions.
async function rowCounts(su: pg.Client, workspaceId: string): Promise<{ vault: number; binding: number }> {
  const r = await su.query<{ v: string; b: string }>(
    `SELECT
       (SELECT count(*) FROM workspace.vault_secrets WHERE workspace_id = $1)               AS v,
       (SELECT count(*) FROM workspace.connector_binding WHERE workspace_id = $1 AND status='active') AS b`,
    [workspaceId],
  );
  return { vault: Number(r.rows[0]!.v), binding: Number(r.rows[0]!.b) };
}

/**
 * Run the locked T1–T10 contract against the given connector config. Returns
 * the number of assertion failures; callers exit non-zero when > 0.
 */
export async function runConnectorE2E(cfg: ConnectorE2EConfig): Promise<number> {
  const WS = workspaceIdForKind(cfg.kind);
  const EMAIL_OWNER = `${cfg.kind}-owner@test.local`;
  const EMAIL_OUTSIDER = `${cfg.kind}-outsider@test.local`;

  let failures = 0;
  const check = (name: string, cond: boolean, extra?: unknown) => {
    if (cond) console.log(`  ✅ ${name}`);
    else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
  };

  // ── Install fetch stub BEFORE the controller is imported ──────────────────
  const realFetch = globalThis.fetch.bind(globalThis);
  type FetchInit = Parameters<typeof globalThis.fetch>[1];
  globalThis.fetch = (async (input: any, init?: FetchInit) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    if (url.startsWith(cfg.validatorStub.urlPrefix)) {
      const headers = new Headers(init?.headers as any);
      const body = init?.body == null
        ? undefined
        : typeof init.body === 'string' ? init.body : String(init.body);
      const { status, body: respBody } = cfg.validatorStub.respond({ headers, body });
      return new Response(JSON.stringify(respBody), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }
    return realFetch(input as any, init);
  }) as typeof globalThis.fetch;

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    // Idempotent teardown of any prior fixture leftovers.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);

    // ── Seed ────────────────────────────────────────────────────────────────
    const userIds: Record<string, string> = {};
    for (const email of [EMAIL_OWNER, EMAIL_OUTSIDER]) {
      const r = await su.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active)
         VALUES ($1, $1, 'x', true) RETURNING id`,
        [email],
      );
      userIds[email] = r.rows[0]!.id;
    }

    // Lazy-mint OWNER's principal so we can seed membership; OUTSIDER stays
    // principal-less to exercise the 403 path.
    const principalIds: Record<string, string> = {};
    const r = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userIds[EMAIL_OWNER], EMAIL_OWNER],
    );
    principalIds[EMAIL_OWNER] = r.rows[0]!.id;

    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
      [WS, `${cfg.kind}-ws`, userIds[EMAIL_OWNER]],
    );
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalIds[EMAIL_OWNER]],
    );

    const tokenOwner = mintJwt(userIds[EMAIL_OWNER]!, EMAIL_OWNER);
    const tokenOutsider = mintJwt(userIds[EMAIL_OUTSIDER]!, EMAIL_OUTSIDER);

    // ── Boot the app on a random port ───────────────────────────────────────
    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors`;

    const req = async (token: string | null, method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });

    const goodBody = { authMode: cfg.authMode, payload: cfg.payloadGood };
    const badBody = { authMode: cfg.authMode, payload: cfg.payloadBad };

    try {
      // ── T1 — happy path: paste valid creds → 201 + active binding + ciphertext ─
      console.log(`\n[${cfg.kind}] T1 — happy path`);
      let r1 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, goodBody);
      check('T1: POST → 201', r1.status === 201, await r1.clone().text());
      const t1 = (await r1.json()) as { data?: { binding?: { id: string; kind: string; authMode: string; status: string; credentialsVaultRef: string } } };
      const binding = t1.data?.binding;
      check('T1: response has binding', !!binding);
      check(`T1: binding.kind=${cfg.kind}`, binding?.kind === cfg.kind);
      check(`T1: binding.authMode=${cfg.authMode}`, binding?.authMode === cfg.authMode);
      check('T1: binding.status=active', binding?.status === 'active');
      check(`T1: vaultRef points at connector:${cfg.kind}:<id>`,
        !!binding?.credentialsVaultRef && binding.credentialsVaultRef.startsWith(`connector:${cfg.kind}:`));

      // ── T2 — Bug A regression: FK column stores principal_id, not user_id ──
      console.log(`\n[${cfg.kind}] T2 — Bug A regression: principal_id`);
      const vaultRow = await su.query<{ created_by_principal_id: string; ciphertext: Buffer }>(
        `SELECT created_by_principal_id, ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1`,
        [WS],
      );
      check('T2: exactly 1 vault_secrets row', vaultRow.rows.length === 1);
      check('T2: vault.created_by_principal_id = OWNER principal id',
        vaultRow.rows[0]?.created_by_principal_id === principalIds[EMAIL_OWNER]);
      check('T2: vault.created_by_principal_id ≠ JWT user id',
        vaultRow.rows[0]?.created_by_principal_id !== userIds[EMAIL_OWNER]);
      check('T2: ciphertext is non-empty binary',
        vaultRow.rows[0]?.ciphertext != null && vaultRow.rows[0]!.ciphertext.length > 32);

      const bindingRow = await su.query<{ created_by_principal_id: string; status: string; auth_mode: string }>(
        `SELECT created_by_principal_id, status, auth_mode FROM workspace.connector_binding WHERE workspace_id = $1`,
        [WS],
      );
      check('T2: exactly 1 connector_binding row', bindingRow.rows.length === 1);
      check('T2: binding.created_by_principal_id = OWNER principal id',
        bindingRow.rows[0]?.created_by_principal_id === principalIds[EMAIL_OWNER]);

      // ── T3 — guardrail: bannedMode → 409 mode-not-allowed ─────────────────
      console.log(`\n[${cfg.kind}] T3 — guardrail: ${cfg.kind}+${cfg.bannedMode} → 409`);
      const r3 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, { authMode: cfg.bannedMode, payload: cfg.payloadGood });
      check(`T3: ${cfg.kind}+${cfg.bannedMode} → 409`, r3.status === 409, await r3.clone().text());
      const t3 = (await r3.json()) as { type?: string };
      check('T3: error type = mode-not-allowed', t3.type === 'https://api.nomik.ai/problems/mode-not-allowed');

      // ── T4 — D57 fail-closed: invalid creds → 412 + NO new rows ────────────
      console.log(`\n[${cfg.kind}] T4 — fail-closed: bad creds → 412 + no DB writes`);
      // Free the active slot first so we hit the validator, not the dup path.
      const revokeT1 = await req(tokenOwner, 'DELETE', `/${binding!.id}`);
      check('T4: precondition revoke T1 → 200', revokeT1.status === 200);

      const before = await rowCounts(su, WS);
      const r4 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, badBody);
      check('T4: bad creds → 412', r4.status === 412, await r4.clone().text());
      const t4 = (await r4.json()) as { type?: string };
      check('T4: error type = invalid_credential', t4.type === 'https://api.nomik.ai/problems/invalid_credential');
      const after = await rowCounts(su, WS);
      check('T4: no NEW vault row on bad creds', after.vault === before.vault);
      check('T4: no NEW active binding row on bad creds', after.binding === before.binding);

      // ── T5 — duplicate binding: second POST for (kind,mode) → 409 ──────────
      console.log(`\n[${cfg.kind}] T5 — duplicate → 409 binding-already-active`);
      const r5pre = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, goodBody);
      check('T5: precondition re-paste after revoke → 201', r5pre.status === 201);
      const r5 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, goodBody);
      check('T5: duplicate POST → 409', r5.status === 409, await r5.clone().text());
      const t5 = (await r5.json()) as { type?: string };
      check('T5: error type = binding-already-active', t5.type === 'https://api.nomik.ai/problems/binding-already-active');

      // ── T6 — unauthenticated → 401 ─────────────────────────────────────────
      console.log(`\n[${cfg.kind}] T6 — no auth → 401`);
      const r6 = await req(null, 'POST', `/${cfg.kind}/connections`, goodBody);
      check('T6: no token → 401', r6.status === 401);

      // ── T7 — outsider (valid JWT, not a member) → 403 ─────────────────────
      console.log(`\n[${cfg.kind}] T7 — outsider → 403`);
      const r7 = await req(tokenOutsider, 'POST', `/${cfg.kind}/connections`, goodBody);
      check('T7: outsider POST → 403', r7.status === 403);

      // ── T8 — list returns the active binding ──────────────────────────────
      console.log(`\n[${cfg.kind}] T8 — GET /connectors returns active binding`);
      const r8 = await req(tokenOwner, 'GET', '');
      check('T8: list → 200', r8.status === 200);
      const t8 = (await r8.json()) as { data?: { bindings?: Array<{ kind: string; status: string }> } };
      check(`T8: list contains active ${cfg.kind} binding`,
        !!t8.data?.bindings?.some((b) => b.kind === cfg.kind && b.status === 'active'));

      // ── T9 — Bug B regression: synthetic vault failure → 5xx JSON + survives ─
      console.log(`\n[${cfg.kind}] T9 — async error → 5xx JSON, process survives`);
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
            return Promise.reject(new Error('synthetic vault_secrets insert failure (Bug B regression)'));
          }
          return origQuery(sqlOrQuery as never, params as never);
        }) as typeof moduleAny.controller.db.query;

        // Free the (kind, mode) slot so we exercise the insert, not the dup path.
        await su.query(`UPDATE workspace.connector_binding SET status = 'revoked' WHERE workspace_id = $1`, [WS]);

        const r9 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, goodBody);
        check('T9: async error → 5xx JSON', r9.status >= 500 && r9.status < 600, `status=${r9.status}`);
        const t9 = await r9.json().catch(() => null);
        check('T9: response body parses as JSON', t9 !== null);

        // Restore + confirm process still alive (a follow-up POST succeeds).
        moduleAny.controller.db.query = origQuery;
        const r9post = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, goodBody);
        check('T9: POST after synthetic failure → 201 (process alive)',
          r9post.status === 201, await r9post.clone().text());
      } else {
        check('T9: connectorsModule exposed on app (test seam)', false);
      }

      // ── T10 — revoke flow ─────────────────────────────────────────────────
      console.log(`\n[${cfg.kind}] T10 — revoke flow`);
      const r10list = await req(tokenOwner, 'GET', '');
      const all = ((await r10list.json()) as { data?: { bindings?: Array<{ id: string; status: string }> } }).data?.bindings ?? [];
      const activeId = all.find((b) => b.status === 'active')?.id;
      check('T10: an active binding exists to revoke', !!activeId);
      if (activeId) {
        const rev = await req(tokenOwner, 'DELETE', `/${activeId}`);
        check('T10: revoke → 200', rev.status === 200);
        const after = await su.query<{ status: string }>(
          `SELECT status FROM workspace.connector_binding WHERE id = $1`, [activeId],
        );
        check('T10: revoked row status changed', after.rows[0]?.status !== 'active');
      }
    } finally {
      server.close();
    }
  } finally {
    // Teardown — leave the DB exactly as we found it.
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM identity.principals WHERE user_id IN (
      SELECT id FROM auth.users WHERE email = ANY($1)
    )`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);
    await su.end();
    globalThis.fetch = realFetch;
  }

  console.log(`\n[${cfg.kind}] ${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  return failures;
}
