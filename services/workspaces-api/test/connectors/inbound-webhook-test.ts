#!/usr/bin/env tsx
// WS-CONNECTORS Phase E — InboundWebhookController integration test.
//
// Boots WorkspaceServiceApp in-process (same pattern as dispatch-action-test);
// seeds a workspace + active binding + vault secret; POSTs to the new
// /v1/webhooks/:kind/:bindingId route with valid + invalid signatures and
// asserts the documented branches:
//   ✓ unknown-kind                                 → 404
//   ✓ no inbound surface (vapi route, no secret)   → 412
//   ✓ binding not found                            → 404
//   ✓ valid signature (zapier)                     → 202 + audit row
//   ✓ tampered body                                → 401 + audit row outcome=signature_invalid
//   ✓ stale timestamp                              → 401
//   ✓ register/rotate signing secret               → 200 + UPSERT
//   ✓ webhook-status surface for the Triggers UI   → 200 + recent_triggers

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import http from 'http';
import { createHmac } from 'node:crypto';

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

const WS = '77777777-7777-4777-8777-777777777777';
const EMAIL_OWNER = 'inbound-webhook-owner@test.local';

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

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL_OWNER]);

    const userR = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [EMAIL_OWNER],
    );
    const userId = userR.rows[0]!.id;
    const principalR = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userId, EMAIL_OWNER],
    );
    const principalId = principalR.rows[0]!.id;
    // Bind app.current_workspace before workspace insert so the
    // seed_oracle_quota AFTER INSERT trigger satisfies its RLS policy
    // (per dispatch-action-test pattern).
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'inbound-webhook-ws', $2)`,
      [WS, userId],
    );
    // Keep app.current_workspace bound through all subsequent inserts —
    // workspace_members + connector_binding both have FORCE RLS scoped to it.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalId],
    );

    // Active zapier binding (no need for credential rows for the inbound
    // path; the vault SECRET is a separate row keyed by webhook_secret).
    const bindingR = await su.query<{ id: string }>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id)
       VALUES ($1, 'zapier', 'api_key', 'active', 'placeholder', $2)
       RETURNING id`,
      [WS, principalId],
    );
    const bindingId = bindingR.rows[0]!.id;
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);

    const token = mint(userId, EMAIL_OWNER);

    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseWs = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors`;
    // POST /v1/webhooks/:workspaceId/:kind/:bindingId — workspaceId in URL
    // so the receiver can bind the RLS GUC via workspaceContext middleware.
    const baseWebhook = `http://127.0.0.1:${port}/v1/webhooks/${WS}`;

    try {
      // ── 0. Unknown kind → 404 ────────────────────────────────────────────
      {
        const r = await fetch(`${baseWebhook}/not-a-real-kind/${bindingId}`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        check('unknown kind → 404', r.status === 404, r.status);
      }

      // ── 1. No secret registered yet → 412 ───────────────────────────────
      {
        const r = await fetch(`${baseWebhook}/zapier/${bindingId}`, {
          method: 'POST', body: '{}',
          headers: { 'content-type': 'application/json', 'x-zapier-signature': 't=1700000000,v1=deadbeef' },
        });
        check('no secret registered → 412', r.status === 412, r.status);
        const body = await r.json() as { detail?: string };
        check('412 instructs operator to register secret', !!body.detail?.includes('webhook-secret'), body.detail);
      }

      // ── 2. Register a signing secret via the operator endpoint ──────────
      const signingSecret = 'super-long-shared-secret-32-chars-min';
      {
        const r = await fetch(`${baseWs}/zapier/${bindingId}/webhook-secret`, {
          method: 'POST',
          body: JSON.stringify({ secret: signingSecret }),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        });
        check('register signing secret → 200', r.status === 200, r.status);
        const body = await r.json() as { data?: { webhook_url?: string } };
        const wu = body.data?.webhook_url ?? '';
        check('register returns webhook_url with workspaceId in path', wu.includes(`/v1/webhooks/${WS}/`), wu);
        check('register returns webhook_url with kind+bindingId in path', wu.includes(`/zapier/${bindingId}`), wu);
      }

      // ── 3. Weak secret rejected ─────────────────────────────────────────
      {
        const r = await fetch(`${baseWs}/zapier/${bindingId}/webhook-secret`, {
          method: 'POST',
          body: JSON.stringify({ secret: 'tiny' }),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        });
        check('weak secret rejected → 400', r.status === 400, r.status);
      }

      // ── 4. Valid signed POST → 202 + envelope ───────────────────────────
      const body = JSON.stringify({ event: 'deal_closed', amount: 5000, nomik_event_class: 'threshold' });
      const ts = String(Math.floor(Date.now() / 1000));
      const hmac = createHmac('sha256', signingSecret).update(`${ts}.${body}`).digest('hex');
      {
        const r = await fetch(`${baseWebhook}/zapier/${bindingId}`, {
          method: 'POST', body,
          headers: { 'content-type': 'application/json', 'x-zapier-signature': `t=${ts},v1=${hmac}` },
        });
        check('valid signature → 202', r.status === 202, r.status);
        const out = await r.json() as { data?: { accepted: boolean; event_class: string; subject: string } };
        check('event_class derived from explicit tag', out.data?.event_class === 'threshold', out.data?.event_class);
        check('subject pattern matches t.<wsId>.events.<class>.<kind>', out.data?.subject === `t.${WS}.events.threshold.zapier`, out.data?.subject);
      }

      // ── 5. Audit row written ────────────────────────────────────────────
      // outcome reflects publish state: 'delivered' when an EventsBusPool is
      // wired (production), 'publish_failed' when no pool is in env (this
      // test runs without NATS_OPERATOR_SEED so the receiver's getBus
      // returns null — semantically correct: the event WAS dropped). Both
      // are valid acceptance — what matters is the audit row + event_class
      // are recorded so the Triggers tab shows the operator what arrived.
      {
        const r = await su.query<{ kind: string; outcome: string; event_class: string }>(
          `SELECT kind, outcome, event_class FROM workspace.connector_audit_log WHERE workspace_id = $1 AND binding_id = $2 ORDER BY id DESC LIMIT 1`,
          [WS, bindingId],
        );
        check('audit row inserted', r.rows.length === 1, r.rows);
        check('audit kind = zapier', r.rows[0]?.kind === 'zapier');
        check(
          'audit outcome = delivered | publish_failed',
          r.rows[0]?.outcome === 'delivered' || r.rows[0]?.outcome === 'publish_failed',
          r.rows[0]?.outcome,
        );
        check('audit event_class = threshold', r.rows[0]?.event_class === 'threshold');
      }

      // ── 6. Tampered body → 401 + audit row outcome=signature_invalid ───
      {
        const r = await fetch(`${baseWebhook}/zapier/${bindingId}`, {
          method: 'POST', body: '{"event":"tampered"}',
          headers: { 'content-type': 'application/json', 'x-zapier-signature': `t=${ts},v1=${hmac}` },
        });
        check('tampered body → 401', r.status === 401, r.status);
        const r2 = await su.query<{ outcome: string }>(
          `SELECT outcome FROM workspace.connector_audit_log WHERE workspace_id = $1 AND binding_id = $2 ORDER BY id DESC LIMIT 1`,
          [WS, bindingId],
        );
        check('audit row outcome=signature_invalid', r2.rows[0]?.outcome === 'signature_invalid');
      }

      // ── 7. Stale timestamp → 401 ────────────────────────────────────────
      {
        const staleTs = String(Math.floor(Date.now() / 1000) - 600);
        const staleHmac = createHmac('sha256', signingSecret).update(`${staleTs}.${body}`).digest('hex');
        const r = await fetch(`${baseWebhook}/zapier/${bindingId}`, {
          method: 'POST', body,
          headers: { 'content-type': 'application/json', 'x-zapier-signature': `t=${staleTs},v1=${staleHmac}` },
        });
        check('stale timestamp → 401', r.status === 401, r.status);
      }

      // ── 8. Unknown bindingId → 404 ──────────────────────────────────────
      {
        const r = await fetch(`${baseWebhook}/zapier/00000000-0000-4000-8000-000000000000`, {
          method: 'POST', body: '{}',
          headers: { 'content-type': 'application/json', 'x-zapier-signature': `t=${ts},v1=${hmac}` },
        });
        check('unknown bindingId → 404', r.status === 404, r.status);
      }

      // ── 9. webhook-status surface ───────────────────────────────────────
      {
        const r = await fetch(`${baseWs}/zapier/${bindingId}/webhook-status`, {
          headers: { authorization: `Bearer ${token}` },
        });
        check('webhook-status → 200', r.status === 200, r.status);
        const out = await r.json() as { data?: { secret_set: boolean; recent_triggers: Array<unknown>; webhook_url: string } };
        check('secret_set=true', out.data?.secret_set === true);
        check('recent_triggers has entries', (out.data?.recent_triggers ?? []).length >= 2);
        check('webhook_url present', !!out.data?.webhook_url);
      }

      if (failures === 0) console.log('\n✅ all inbound-webhook checks passed');
      else { console.error(`\n❌ ${failures} check(s) failed`); process.exit(1); }
    } finally {
      server.close();
      await svc.shutdown?.();
    }
  } finally {
    await su.end();
  }
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
