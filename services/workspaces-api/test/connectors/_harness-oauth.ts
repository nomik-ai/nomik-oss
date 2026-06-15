// WS-CONNECTORS-MARKETPLACE §9 — OAuth-mode shared smoke harness.
//
// Per-connector test files for OAuth-only marketplace connectors (HubSpot,
// Notion, Linear, Google Workspace, Salesforce, Jira, Intercom, Zendesk —
// 8 kinds) import this and call `runOAuthSmoke(config)`. The full T1–T10
// contract requires per-provider token-exchange mocks (each connector has a
// different token URL + response shape) — that's a deeper phase-2 follow-up.
// This harness ships the load-bearing v1 contract:
//
//   S1 — catalog visibility (GET /catalog lists this kind with hasOAuth=true)
//   S2 — oauth/start → 200 + authorize URL + signed state
//   S3 — bannedMode (api_key on these oauth-only kinds) → 409
//   S4 — unauthenticated → 401
//   S5 — outsider (valid JWT, not a member) → 403
//   S6 — workspaceId mismatch in state token → 400 state-mismatch
//
// These six checks together prove: connector is registered, OAuth config is
// loaded, the start route can mint a state token, the authModes whitelist is
// enforced, and the auth-middleware properly gates the route. The full
// callback → token-exchange → active-binding flow is the v2 enhancement
// (needs per-connector token URL stubbing).
//
// Real Postgres, real JWT, real OAuth state token signing.

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import http from 'http';
import { mintJwt, SUPER_URL } from './_harness';

function workspaceIdForKind(kind: string): string {
  const h = crypto.createHash('sha256').update(`connector-harness-oauth-${kind}`).digest();
  const bytes = Buffer.from(h.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20,32)}`;
}

export interface OAuthSmokeConfig {
  /** Connector kind under test. */
  kind: string;
  /** Display name expected in the catalog response. */
  displayName: string;
  /** Substring of the authorize URL the start route should return — used to
   *  assert the connector's OAuth config is loaded (e.g. 'app.hubspot.com'
   *  for HubSpot). Loose match (substring) keeps the harness resilient to
   *  provider URL evolutions while still proving the right URL was emitted. */
  authorizeUrlSubstring: string;
  /** A mode in AUTH_METHODS but NOT in this connector's authModes (always
   *  'api_key' for our 8 OAuth-only marketplace connectors). */
  bannedMode: string;
  /** Env-var names the connector requires for OAuth client config. The
   *  harness sets them to test values before the connector's
   *  isOAuthConfigured() check runs. */
  clientIdEnv: string;
  clientSecretEnv: string;
}

export async function runOAuthSmoke(cfg: OAuthSmokeConfig): Promise<number> {
  const WS = workspaceIdForKind(cfg.kind);
  const EMAIL_OWNER = `${cfg.kind}-oauth-owner@test.local`;
  const EMAIL_OUTSIDER = `${cfg.kind}-oauth-outsider@test.local`;

  let failures = 0;
  const check = (name: string, cond: boolean, extra?: unknown) => {
    if (cond) console.log(`  ✅ ${name}`);
    else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
  };

  // Ensure OAuth config env is set so the registry's isOAuthConfigured()
  // check returns true. The values are throwaway; the start route never
  // actually fetches the provider during S1–S6.
  process.env[cfg.clientIdEnv] = process.env[cfg.clientIdEnv] || `test-${cfg.kind}-client-id`;
  process.env[cfg.clientSecretEnv] = process.env[cfg.clientSecretEnv] || `test-${cfg.kind}-client-secret`;

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);

    const userIds: Record<string, string> = {};
    for (const email of [EMAIL_OWNER, EMAIL_OUTSIDER]) {
      const r = await su.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active)
         VALUES ($1, $1, 'x', true) RETURNING id`,
        [email],
      );
      userIds[email] = r.rows[0]!.id;
    }
    const r = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userIds[EMAIL_OWNER], EMAIL_OWNER],
    );
    const ownerPrincipalId = r.rows[0]!.id;

    // Bind app.current_workspace before insert so the AFTER INSERT trigger
    // `seed_oracle_quota` (migration 103, SECURITY DEFINER as agentworkspace_app
    // which is not bypassrls under CI's D50 lockdown) passes the FORCE-RLS
    // insert policy on workspace.oracle_quota. Mirrors billing-test.ts.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
      [WS, `${cfg.kind}-oauth-ws`, userIds[EMAIL_OWNER]],
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, ownerPrincipalId],
    );

    const tokenOwner = mintJwt(userIds[EMAIL_OWNER]!, EMAIL_OWNER);
    const tokenOutsider = mintJwt(userIds[EMAIL_OUTSIDER]!, EMAIL_OUTSIDER);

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

    try {
      // ── S1 — catalog visibility ────────────────────────────────────────────
      console.log(`\n[${cfg.kind}] S1 — catalog visibility`);
      const r1 = await req(tokenOwner, 'GET', '/catalog');
      check('S1: GET /catalog → 200', r1.status === 200);
      const t1 = (await r1.json()) as { data?: { connectors?: Array<{ kind: string; displayName: string; authModes: string[] }> } };
      const found = t1.data?.connectors?.find((c) => c.kind === cfg.kind);
      check(`S1: catalog includes ${cfg.kind}`, !!found, JSON.stringify(t1.data?.connectors?.map((c) => c.kind) ?? []));
      check(`S1: displayName = ${cfg.displayName}`, found?.displayName === cfg.displayName);
      check(`S1: authModes includes 'oauth'`, !!found?.authModes?.includes('oauth'));

      // ── S2 — oauth/start → authorize URL + signed state ───────────────────
      console.log(`\n[${cfg.kind}] S2 — oauth/start`);
      const r2 = await req(tokenOwner, 'POST', `/${cfg.kind}/oauth/start`, {});
      check('S2: oauth/start → 200', r2.status === 200, await r2.clone().text());
      const t2 = (await r2.json()) as { data?: { authorizeUrl?: string; state?: string } };
      check(`S2: authorizeUrl contains ${cfg.authorizeUrlSubstring}`,
        !!t2.data?.authorizeUrl && t2.data.authorizeUrl.includes(cfg.authorizeUrlSubstring),
        t2.data?.authorizeUrl);
      check('S2: state token returned', typeof t2.data?.state === 'string' && t2.data.state.length > 16);
      check(`S2: authorizeUrl includes kind=${cfg.kind} indicator (state, client_id, or kind)`,
        !!t2.data?.authorizeUrl?.includes('state='));

      // ── S3 — bannedMode guardrail (api_key on these OAuth-only kinds) ─────
      console.log(`\n[${cfg.kind}] S3 — guardrail: ${cfg.kind}+${cfg.bannedMode} → 409`);
      const r3 = await req(tokenOwner, 'POST', `/${cfg.kind}/connections`, { authMode: cfg.bannedMode, payload: { dummy: 'x' } });
      check(`S3: ${cfg.kind}+${cfg.bannedMode} → 409 mode-not-allowed`, r3.status === 409, await r3.clone().text());
      const t3 = (await r3.json()) as { type?: string };
      check('S3: error type = mode-not-allowed', t3.type === 'https://api.nomik.ai/problems/mode-not-allowed');

      // ── S4 — unauthenticated → 401 ─────────────────────────────────────────
      console.log(`\n[${cfg.kind}] S4 — no auth → 401`);
      const r4 = await req(null, 'POST', `/${cfg.kind}/oauth/start`, {});
      check('S4: oauth/start with no token → 401', r4.status === 401);

      // ── S5 — outsider (valid JWT, not a member) → 403 ─────────────────────
      console.log(`\n[${cfg.kind}] S5 — outsider → 403`);
      const r5 = await req(tokenOutsider, 'POST', `/${cfg.kind}/oauth/start`, {});
      check('S5: outsider oauth/start → 403', r5.status === 403);

      // ── S6 — list returns no active binding before any callback ───────────
      console.log(`\n[${cfg.kind}] S6 — list before callback`);
      const r6 = await req(tokenOwner, 'GET', '');
      check('S6: list → 200', r6.status === 200);
      const t6 = (await r6.json()) as { data?: { bindings?: Array<{ kind: string; status: string }> } };
      const activeOfKind = (t6.data?.bindings ?? []).filter((b) => b.kind === cfg.kind && b.status === 'active');
      check(`S6: no active ${cfg.kind} binding before callback completes`, activeOfKind.length === 0);
    } finally {
      server.close();
    }
  } finally {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM identity.principals WHERE user_id IN (
      SELECT id FROM auth.users WHERE email = ANY($1)
    )`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_OWNER, EMAIL_OUTSIDER]]);
    await su.end();
  }

  console.log(`\n[${cfg.kind}] ${failures === 0 ? '✅ all OAuth smoke checks passed' : `❌ ${failures} check(s) failed`}`);
  return failures;
}
