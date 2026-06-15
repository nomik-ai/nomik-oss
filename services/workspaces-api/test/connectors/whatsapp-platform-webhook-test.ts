#!/usr/bin/env tsx
// WS-CONNECTORS — WhatsApp Tech-Provider (Model A) app-level webhook test.
//
// Model A = Nomik owns ONE Meta App; ALL tenants' events land on ONE URL
// (/v1/webhooks/whatsapp) and route by phone_number_id (migration 127 index).
// This test proves the multi-tenant property end to end:
//   ✓ GET challenge → 200 + echo when hub.verify_token == env token
//   ✓ GET challenge → 403 on token mismatch
//   ✓ GET challenge → 400 on wrong hub.mode
//   ✓ POST valid HMAC, known phone_number_id → 200 + matched + classified
//   ✓ POST unknown phone_number_id → 200 + matched=0 (no retry storm)
//   ✓ POST tampered body → 401
//   ✓ POST batched payload spanning TWO tenants → fans out, each routed to
//     its own workspace (the core multi-tenant guarantee)
//
// Platform secrets come from env (set before the server import):
//   WHATSAPP_OAUTH_CLIENT_SECRET  → X-Hub-Signature-256 HMAC key (Meta App Secret)
//   WHATSAPP_WEBHOOK_VERIFY_TOKEN → GET challenge token

import pg from 'pg';
import crypto from 'crypto';
import http from 'http';
import { createHmac } from 'node:crypto';

const { publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;

const APP_SECRET = 'meta-app-secret-platform-level-32+chars';
const VERIFY_TOKEN = 'platform-verify-token-operator-chosen-32+';
process.env.WHATSAPP_OAUTH_CLIENT_SECRET = APP_SECRET;
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = VERIFY_TOKEN;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS1 = '55555555-5555-4555-8555-555555555551';
const WS2 = '55555555-5555-4555-8555-555555555552';
const EMAIL1 = 'wa-platform-owner-1@test.local';
const EMAIL2 = 'wa-platform-owner-2@test.local';
const PNID_A = '100000000000001'; // → WS1
const PNID_B = '100000000000002'; // → WS2

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function seedTenant(su: pg.Client, ws: string, email: string, pnid: string): Promise<void> {
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [ws]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [email]);
  const userR = await su.query<{ id: string }>(
    `INSERT INTO auth.users (email, display_name, password_hash, is_active)
     VALUES ($1, $1, 'x', true) RETURNING id`,
    [email],
  );
  const userId = userR.rows[0]!.id;
  const principalR = await su.query<{ id: string }>(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, $2)
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [userId, email],
  );
  const principalId = principalR.rows[0]!.id;
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
  await su.query(`INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`, [ws, `wa-platform-${ws.slice(-1)}`, userId]);
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner') ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [ws, principalId],
  );
  const bindingR = await su.query<{ id: string }>(
    `INSERT INTO workspace.connector_binding
       (workspace_id, kind, auth_mode, status, credentials_vault_ref, created_by_principal_id)
     VALUES ($1, 'whatsapp', 'oauth', 'active', 'placeholder', $2) RETURNING id`,
    [ws, principalId],
  );
  const bindingId = bindingR.rows[0]!.id;
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  // Routing table is non-RLS (migration 127) — insert directly.
  await su.query(
    `INSERT INTO workspace.whatsapp_inbound_routing (phone_number_id, workspace_id, binding_id, display_phone_number)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (phone_number_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, binding_id = EXCLUDED.binding_id`,
    [pnid, ws, bindingId, `1555000000${ws.slice(-1)}`],
  );
}

function messageEntry(pnid: string, from: string, body: string): unknown {
  return {
    id: `WABA_${pnid}`,
    changes: [{
      field: 'messages',
      value: {
        messaging_product: 'whatsapp',
        metadata: { display_phone_number: '15550000000', phone_number_id: pnid },
        messages: [{ type: 'text', from, text: { body } }],
      },
    }],
  };
}

async function main(): Promise<void> {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  try {
    await seedTenant(su, WS1, EMAIL1, PNID_A);
    await seedTenant(su, WS2, EMAIL2, PNID_B);

    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}/v1/webhooks/whatsapp`;

    try {
      // ── 1. GET challenge happy path ─────────────────────────────────────
      {
        const challenge = 'app-level-challenge-xyz';
        const r = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=${challenge}`);
        check('GET challenge valid → 200', r.status === 200, r.status);
        check('GET challenge echoes challenge', (await r.text()) === challenge);
      }
      // ── 2. GET challenge wrong token → 403 ──────────────────────────────
      {
        const r = await fetch(`${base}?hub.mode=subscribe&hub.verify_token=nope-wrong-token-padded-32char&hub.challenge=1`);
        check('GET challenge wrong token → 403', r.status === 403, r.status);
      }
      // ── 3. GET challenge wrong mode → 400 ───────────────────────────────
      {
        const r = await fetch(`${base}?hub.mode=delete&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}&hub.challenge=1`);
        check('GET challenge wrong hub.mode → 400', r.status === 400, r.status);
      }

      // ── 4. POST valid HMAC, known phone → 200 + matched=1 ──────────────
      {
        const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [messageEntry(PNID_A, '15559990000', 'hello WS1')] });
        const hmac = createHmac('sha256', APP_SECRET).update(body).digest('hex');
        const r = await fetch(base, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac}` } });
        check('POST known phone → 200', r.status === 200, r.status);
        const out = await r.json() as { data?: { matched: number; total: number; results: Array<{ event_class: string }> } };
        check('matched=1', out.data?.matched === 1, out.data);
        check('classified mention', out.data?.results?.[0]?.event_class === 'mention', out.data?.results);
      }

      // ── 5. POST unknown phone → 200 + matched=0 ────────────────────────
      {
        const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [messageEntry('999999999999999', '15559990000', 'orphan')] });
        const hmac = createHmac('sha256', APP_SECRET).update(body).digest('hex');
        const r = await fetch(base, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac}` } });
        check('POST unknown phone → 200 (no retry storm)', r.status === 200, r.status);
        const out = await r.json() as { data?: { matched: number; total: number } };
        check('matched=0 for unknown phone', out.data?.matched === 0, out.data);
      }

      // ── 6. POST tampered body → 401 ────────────────────────────────────
      {
        const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [messageEntry(PNID_A, '1', 'real')] });
        const hmac = createHmac('sha256', APP_SECRET).update(body).digest('hex');
        const r = await fetch(base, { method: 'POST', body: body.replace('real', 'TAMPERED'), headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac}` } });
        check('POST tampered → 401', r.status === 401, r.status);
      }

      // ── 7. Multi-tenant fan-out: one POST, two phone numbers, two WS ───
      {
        const body = JSON.stringify({
          object: 'whatsapp_business_account',
          entry: [messageEntry(PNID_A, '15551110000', 'for WS1'), messageEntry(PNID_B, '15552220000', 'for WS2')],
        });
        const hmac = createHmac('sha256', APP_SECRET).update(body).digest('hex');
        const r = await fetch(base, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${hmac}` } });
        check('POST batched 2-tenant → 200', r.status === 200, r.status);
        const out = await r.json() as { data?: { matched: number; total: number; results: Array<{ phone_number_id: string }> } };
        check('fan-out matched both tenants', out.data?.matched === 2, out.data);
        const phones = (out.data?.results ?? []).map((x) => x.phone_number_id).sort();
        check('both phone_number_ids routed', JSON.stringify(phones) === JSON.stringify([PNID_A, PNID_B].sort()), phones);

        // Audit rows landed in the CORRECT (isolated) workspaces.
        const a1 = await su.query(`SELECT count(*)::int AS n FROM workspace.connector_audit_log WHERE workspace_id = $1`, [WS1]);
        const a2 = await su.query(`SELECT count(*)::int AS n FROM workspace.connector_audit_log WHERE workspace_id = $1`, [WS2]);
        check('WS1 has audit rows', (a1.rows[0] as { n: number }).n >= 1, a1.rows[0]);
        check('WS2 has audit rows', (a2.rows[0] as { n: number }).n >= 1, a2.rows[0]);
      }

      if (failures === 0) console.log('\n✅ all whatsapp-platform-webhook checks passed');
      else { console.error(`\n❌ ${failures} check(s) failed`); process.exit(1); }
    } finally {
      server.close();
      await svc.shutdown?.();
    }
  } finally {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS1, WS2]]).catch(() => {});
    await su.end();
  }
}

main().catch((err) => {
  console.error('fatal:', err);
  process.exit(1);
});
