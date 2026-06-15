#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §3 / D-CPBH-8 — vault_secrets.binding_id population gate.
//
// The three server-side credential paths (createConnection / mockBind / deriveCredential) write the
// vault row BEFORE the binding exists, then back-fill vault_secrets.binding_id via the shared
// linkVaultToBinding helper. If that back-fill is ever dropped, binding_id stays NULL and migration-
// 166's ON DELETE CASCADE matches nothing — the privacy promise (token destroyed on principal-erase)
// silently rots. This gate drives the mockBind path (no live creds) over real HTTP and asserts the
// vault row's binding_id == the new binding's id. It MUST FAIL if the linkVaultToBinding call is
// removed. (oauthCallback sets binding_id inline; createConnection/deriveCredential share the same
// helper this proves.)
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-binding-id-populated

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import http from 'http';

process.env.MOCK_CONNECTORS = '1'; // gate mockBind on (controller 404s without it)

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

const WS = '8b1d0000-0000-4000-8000-0000000b1d00';
const OWNER = 'binding-id-owner@test.local';

const mint = (userId: string, email: string) =>
  jwt.sign({ userId, email, displayName: email, isActive: true, isEmailVerified: true },
    TEST_PRIVATE_KEY, { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' });

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`); else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();
  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER]);
    const u = await su.query<{ id: string }>(`INSERT INTO auth.users (email,display_name,password_hash,is_active) VALUES ($1,$1,'x',true) RETURNING id`, [OWNER]);
    const p = await su.query<{ id: string }>(`INSERT INTO identity.principals (type,user_id,display_name) VALUES ('human',$1,$2) ON CONFLICT (user_id) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id`, [u.rows[0]!.id, OWNER]);
    await su.query(`SELECT set_config('app.current_workspace',$1,false)`, [WS]);
    await su.query(`INSERT INTO workspace.workspaces (id,name,owner_id) VALUES ($1,'binding-id-ws',$2)`, [WS, u.rows[0]!.id]);
    await su.query(`SELECT set_config('app.current_workspace','',false)`);
    await su.query(`INSERT INTO workspace.workspace_members (workspace_id,principal_id,role) VALUES ($1,$2,'owner') ON CONFLICT (workspace_id,principal_id) DO UPDATE SET role=EXCLUDED.role`, [WS, p.rows[0]!.id]);

    const { WorkspaceServiceApp } = await import('../../src/server');
    const svc = new WorkspaceServiceApp();
    await svc.initialize();
    const server = http.createServer(svc.getApp());
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
      console.log('\n▶ mockBind (createConnection-family path) → vault_secrets.binding_id back-filled (D-CPBH-8)');
      const res = await fetch(`${base}/v1/workspaces/${WS}/connectors/mock/bind`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${mint(u.rows[0]!.id, OWNER)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'stripe' }),
      });
      check('mock/bind → 2xx', res.status >= 200 && res.status < 300, await res.clone().text());
      const body = (await res.json()) as { data?: { binding?: { id: string } } };
      const bindingId = body.data?.binding?.id;
      check('binding id returned', typeof bindingId === 'string', body);

      const vault = (await su.query<{ binding_id: string | null }>(
        `SELECT v.binding_id FROM workspace.vault_secrets v
           JOIN workspace.connector_binding b ON b.workspace_id = v.workspace_id AND b.credentials_vault_ref = v.key_name
          WHERE b.id = $1`, [bindingId])).rows[0];
      check('vault row exists for the binding', !!vault, vault);
      check('vault_secrets.binding_id == the binding id (back-fill ran)', vault?.binding_id === bindingId, vault);
    } finally {
      server.close();
    }
  } finally {
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM identity.principals WHERE user_id IN (SELECT id FROM auth.users WHERE email = $1)`, [OWNER]);
    await su.query(`DELETE FROM auth.users WHERE email = $1`, [OWNER]);
    await su.end();
  }
  console.log(`\n${failures === 0 ? '✅ all checks passed' : `❌ ${failures} check(s) failed`}`);
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.error('fatal:', e); process.exit(2); });
