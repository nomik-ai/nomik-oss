#!/usr/bin/env tsx
// WS-CONNECTORS Phase E — WhatsApp end-to-end webhook test.
//
// Covers the production-blocker surfaces verified by the deep audit:
//   ✓ Register webhook secret with { secret, verify_token } UPSERT (new)
//   ✓ GET challenge → 200 + plaintext echo when verify_token matches
//   ✓ GET challenge → 403 when verify_token mismatches
//   ✓ GET challenge → 400 when hub.mode != 'subscribe'
//   ✓ GET challenge → 412 when no secret blob registered
//   ✓ GET challenge → 412 when blob has signing secret but no verify_token
//     (back-compat path — pre-Meta bindings registered with just { secret })
//   ✓ POST inbound with valid X-Hub-Signature-256 → 202 + classified mention
//   ✓ POST inbound with template_status_update → 202 + classified per state
//   ✓ POST inbound with tampered body → 401
//
// Same in-process server harness as inbound-webhook-test.ts.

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

const WS = '66666666-6666-4666-8666-666666666666';
const EMAIL_OWNER = 'whatsapp-webhook-owner@test.local';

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

async function main(): Promise<void> {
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

    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, 'whatsapp-webhook-ws', $2)`,
      [WS, userId],
    );
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalId],
    );
    const bindingR = await su.query<{ id: string }>(
      `INSERT INTO workspace.connector_binding
         (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id)
       VALUES ($1, 'whatsapp', 'api_key', 'active', 'placeholder', $2)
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
    const baseWebhook = `http://127.0.0.1:${port}/v1/webhooks/${WS}`;

    try {
      // ── 1. GET challenge before any secret → 412 ──────────────────────────
      {
        const url = `${baseWebhook}/whatsapp/${bindingId}?hub.mode=subscribe&hub.verify_token=whatever&hub.challenge=42`;
        const r = await fetch(url);
        check('GET challenge with no secret → 412', r.status === 412, r.status);
      }

      // ── 2. Register secret with ONLY signing secret (no verify_token) ────
      const signingSecret = 'app-secret-meta-shares-with-us-32+';
      {
        const r = await fetch(`${baseWs}/whatsapp/${bindingId}/webhook-secret`, {
          method: 'POST',
          body: JSON.stringify({ secret: signingSecret }),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        });
        check('register signing-only secret → 200', r.status === 200, r.status);
      }

      // ── 3. GET challenge still 412 because verify_token unset ────────────
      {
        const url = `${baseWebhook}/whatsapp/${bindingId}?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=42`;
        const r = await fetch(url);
        check('GET challenge with secret-but-no-verify-token → 412', r.status === 412, r.status);
      }

      // ── 4. Rotate secret to include verify_token ─────────────────────────
      const verifyToken = 'operator-chosen-verify-token-32+chars';
      {
        const r = await fetch(`${baseWs}/whatsapp/${bindingId}/webhook-secret`, {
          method: 'POST',
          body: JSON.stringify({ secret: signingSecret, verify_token: verifyToken }),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        });
        check('register secret + verify_token → 200', r.status === 200, r.status);
      }

      // ── 5. GET challenge happy path → 200 + plaintext challenge ──────────
      {
        const challenge = 'meta-challenge-value-abc123';
        const url = `${baseWebhook}/whatsapp/${bindingId}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(verifyToken)}&hub.challenge=${challenge}`;
        const r = await fetch(url);
        check('GET challenge valid → 200', r.status === 200, r.status);
        const ct = r.headers.get('content-type') ?? '';
        check('GET challenge content-type plaintext', ct.includes('text/plain'), ct);
        const body = await r.text();
        check('GET challenge body echoes hub.challenge', body === challenge, body);
      }

      // ── 6. GET challenge wrong token → 403 ───────────────────────────────
      {
        const url = `${baseWebhook}/whatsapp/${bindingId}?hub.mode=subscribe&hub.verify_token=wrong-token-here-padded-to-32&hub.challenge=42`;
        const r = await fetch(url);
        check('GET challenge wrong token → 403', r.status === 403, r.status);
      }

      // ── 7. GET challenge unsupported hub.mode → 400 ──────────────────────
      {
        const url = `${baseWebhook}/whatsapp/${bindingId}?hub.mode=unsubscribe&hub.verify_token=${encodeURIComponent(verifyToken)}&hub.challenge=42`;
        const r = await fetch(url);
        check('GET challenge wrong hub.mode → 400', r.status === 400, r.status);
      }

      // ── 8. POST inbound with valid HMAC → 202 + mention class ────────────
      const inboundBody = JSON.stringify({
        entry: [{
          id: 'WABA_ID',
          changes: [{
            field: 'messages',
            value: { messages: [{ type: 'text', from: '15551234567', text: { body: 'hello' } }] },
          }],
        }],
      });
      const inboundHmac = createHmac('sha256', signingSecret).update(inboundBody).digest('hex');
      {
        const r = await fetch(`${baseWebhook}/whatsapp/${bindingId}`, {
          method: 'POST',
          body: inboundBody,
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${inboundHmac}` },
        });
        check('POST inbound valid HMAC → 202', r.status === 202, r.status);
        const out = await r.json() as { data?: { event_class: string; reason: string } };
        check('inbound classified as mention', out.data?.event_class === 'mention', out.data?.event_class);
        check('inbound reason = inbound_message', out.data?.reason === 'inbound_message', out.data?.reason);
      }

      // ── 9. POST inbound tampered → 401 ──────────────────────────────────
      {
        const r = await fetch(`${baseWebhook}/whatsapp/${bindingId}`, {
          method: 'POST',
          body: '{"entry":[{"changes":[{"field":"messages","value":{"messages":[]}}]}]}',
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${inboundHmac}` },
        });
        check('POST tampered body → 401', r.status === 401, r.status);
      }

      // ── 10. POST template_status_update REJECTED → threshold class ──────
      const templateBody = JSON.stringify({
        entry: [{
          changes: [{
            field: 'message_template_status_update',
            value: { event: 'REJECTED', message_template_name: 'welcome_v1' },
          }],
        }],
      });
      const templateHmac = createHmac('sha256', signingSecret).update(templateBody).digest('hex');
      {
        const r = await fetch(`${baseWebhook}/whatsapp/${bindingId}`, {
          method: 'POST',
          body: templateBody,
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${templateHmac}` },
        });
        check('POST template_rejected → 202', r.status === 202, r.status);
        const out = await r.json() as { data?: { event_class: string; reason: string } };
        check('template_rejected classified as threshold', out.data?.event_class === 'threshold', out.data?.event_class);
        check('template_rejected reason', out.data?.reason === 'template_rejected', out.data?.reason);
      }

      // ── 11. POST account_alerts → threshold class ───────────────────────
      const alertBody = JSON.stringify({
        entry: [{ changes: [{ field: 'account_alerts', value: { type: 'tier_downgrade' } }] }],
      });
      const alertHmac = createHmac('sha256', signingSecret).update(alertBody).digest('hex');
      {
        const r = await fetch(`${baseWebhook}/whatsapp/${bindingId}`, {
          method: 'POST',
          body: alertBody,
          headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${alertHmac}` },
        });
        check('POST account_alerts → 202', r.status === 202, r.status);
        const out = await r.json() as { data?: { event_class: string } };
        check('account_alerts classified as threshold', out.data?.event_class === 'threshold', out.data?.event_class);
      }

      if (failures === 0) console.log('\n✅ all whatsapp-webhook checks passed');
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
