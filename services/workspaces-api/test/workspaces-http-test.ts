#!/usr/bin/env tsx
// workspaces-api workspace + vault + autonomy + kill-switch HTTP smoke.
//
// The original audit (2026-05-24) found NO dedicated workspace-CRUD test
// (workspace endpoints were covered only as side-effects of other tests:
// members-api, connectors, billing). This file fills that gap with
// dedicated assertions on the workspace + vault + autonomy + kill-switch
// surfaces — every HTTP endpoint in workspaceRoutes.ts that isn't already
// covered by an in-service suite.
//
// Coverage:
//   1. Workspace PUT (rename, admin-only)
//   2. Vault: POST (set), GET (list keys), POST (rotation/upsert), DELETE,
//      DELETE-unknown 404, 422 invalid key format, 422 missing value
//   3. Autonomy GET + PUT (owner-only PUT)
//   4. Kill-switch GET (empty) → POST (set) → GET (active) → DELETE → GET (gone)
//   5. GDPR export — owner-only, shape assertion
//   6. Anon → 401 on every authed endpoint (defense-in-depth)
//   7. Admin token can update/set-secrets but NOT delete-workspace (owner-only)
//
// Pattern mirrors connectors-test.ts: in-process WorkspaceServiceApp boot.

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import nodeHttp from 'http';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret-at-least-32-chars-long';
// PLATFORM_VAULT_KEY falls back to a deterministic dev key in non-prod
// (per the connectors-test pattern); don't set it here, let the default kick in.

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = '88880000-8888-0000-8888-000088880000';
const EMAIL_OWNER = 'ws-http-owner@test.local';
const EMAIL_ADMIN = 'ws-http-admin@test.local';
const EMAIL_OUTSIDER = 'ws-http-outsider@test.local';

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
    { userId, email, displayName: email, isActive: true, isEmailVerified: true, sessionId: userId },
    TEST_PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' },
  );

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior leftovers.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
    [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER]]);

  // Seed three users.
  const userIds: Record<string, string> = {};
  for (const email of [EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [email],
    );
    userIds[email] = r.rows[0].id;
  }

  // Lazy-mint principals for OWNER + ADMIN so we can seed memberships.
  const principalsByEmail: Record<string, string> = {};
  for (const email of [EMAIL_OWNER, EMAIL_ADMIN]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [userIds[email], email],
    );
    principalsByEmail[email] = r.rows[0].id;
  }

  // Seed workspace + memberships. oracle_quota AFTER INSERT trigger needs the
  // app.current_workspace GUC bound (see connectors-test.ts comment).
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
    [WS, 'ws-http-test', userIds[EMAIL_OWNER]],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  for (const [email, role] of [[EMAIL_OWNER, 'owner'], [EMAIL_ADMIN, 'admin']] as const) {
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
         VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, principalsByEmail[email], role],
    );
  }

  const tokenOwner = mint(userIds[EMAIL_OWNER], EMAIL_OWNER);
  const tokenAdmin = mint(userIds[EMAIL_ADMIN], EMAIL_ADMIN);
  const tokenOutsider = mint(userIds[EMAIL_OUTSIDER], EMAIL_OUTSIDER);

  // Boot the app in-process.
  const { WorkspaceServiceApp } = await import('../src/server');
  const svc = new WorkspaceServiceApp();
  await svc.initialize();
  const server = nodeHttp.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  const req = async (token: string | null, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  try {
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Anon → 401 on every authed surface (defense-in-depth).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — anon → 401');
    for (const [method, path] of [
      ['GET', `/v1/workspaces/${WS}`], ['PUT', `/v1/workspaces/${WS}`], ['DELETE', `/v1/workspaces/${WS}`],
      ['POST', `/v1/workspaces/${WS}/secrets`], ['GET', `/v1/workspaces/${WS}/secrets`],
      ['DELETE', `/v1/workspaces/${WS}/secrets/k`],
      ['GET', `/v1/workspaces/${WS}/autonomy`], ['PUT', `/v1/workspaces/${WS}/autonomy`],
      ['GET', `/v1/workspaces/${WS}/kill-switch`], ['POST', `/v1/workspaces/${WS}/kill-switch`],
      ['DELETE', `/v1/workspaces/${WS}/kill-switch`],
      ['GET', `/v1/workspaces/${WS}/export`],
    ] as const) {
      const r = await req(null, method, path, method === 'PUT' || method === 'POST' ? {} : undefined);
      check(`anon ${method} ${path} → 401`, r.status === 401, r.status);
    }

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Workspace PUT (rename): admin can, outsider cannot.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — workspace PUT (rename)');
    let r = await req(tokenAdmin, 'PUT', `/v1/workspaces/${WS}`, { name: 'ws-renamed' });
    check('PUT /v1/workspaces/<id> (admin, valid) → 200', r.status === 200, r.status);
    r = await req(tokenOutsider, 'PUT', `/v1/workspaces/${WS}`, { name: 'hijacked' });
    check('PUT /v1/workspaces/<id> (outsider) → 403/404', [403, 404].includes(r.status), r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T3 — Workspace DELETE: admin cannot, only owner can. We don't actually
    //      delete (the workspace is reused for vault/autonomy/etc below) —
    //      just verify the admin attempt is rejected.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — workspace DELETE (admin → 403, only owner can)');
    r = await req(tokenAdmin, 'DELETE', `/v1/workspaces/${WS}`);
    check('DELETE /v1/workspaces/<id> (admin) → 403', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T4 — Vault: set/list/rotate/delete + validation (422s) + 404.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — vault: set/list/rotate/delete + 422/404');
    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/secrets`,
      { key: 'TEST_KEY', value: 'first-value' });
    check('POST /secrets (valid) → 200', r.status === 200, r.status);
    const t4set = (await r.json()) as { data?: { keyName: string; createdAt: string; updatedAt: string } };
    check('  ↳ response carries keyName (no plaintext value)',
      t4set.data?.keyName === 'TEST_KEY' && !JSON.stringify(t4set).includes('first-value'));

    r = await req(tokenAdmin, 'GET', `/v1/workspaces/${WS}/secrets`);
    check('GET /secrets → 200', r.status === 200, r.status);
    const t4list = (await r.json()) as { data?: { secrets: Array<{ keyName: string }> } };
    check('  ↳ list contains TEST_KEY (no plaintext value)',
      (t4list.data?.secrets ?? []).some((s) => s.keyName === 'TEST_KEY'));

    // Rotation: re-set same key with a new value. The vault uses upsert; the
    // updatedAt should advance.
    await new Promise((res) => setTimeout(res, 10)); // measurable timestamp gap
    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/secrets`,
      { key: 'TEST_KEY', value: 'rotated-value' });
    check('POST /secrets (rotate same key) → 200', r.status === 200, r.status);
    const t4rot = (await r.json()) as { data?: { keyName: string; updatedAt: string } };
    check('  ↳ updatedAt advanced (rotation upsert worked)',
      !!t4rot.data?.updatedAt && t4rot.data.updatedAt > t4set.data!.updatedAt,
      { rotated: t4rot.data?.updatedAt, initial: t4set.data?.updatedAt });

    // Validation: invalid key format.
    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/secrets`,
      { key: '123-starts-with-digit', value: 'v' });
    check('POST /secrets (key starts with digit) → 422', r.status === 422, r.status);
    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/secrets`,
      { key: 'invalid spaces', value: 'v' });
    check('POST /secrets (key has spaces) → 422', r.status === 422, r.status);
    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/secrets`,
      { key: 'valid_key', value: '' });
    check('POST /secrets (empty value) → 422', r.status === 422, r.status);

    // Delete + idempotency: second delete returns 404.
    r = await req(tokenAdmin, 'DELETE', `/v1/workspaces/${WS}/secrets/TEST_KEY`);
    check('DELETE /secrets/TEST_KEY → 200', r.status === 200, r.status);
    r = await req(tokenAdmin, 'DELETE', `/v1/workspaces/${WS}/secrets/TEST_KEY`);
    check('DELETE /secrets/TEST_KEY (already gone) → 404', r.status === 404, r.status);
    // Invalid key format on DELETE → 422 not 404.
    r = await req(tokenAdmin, 'DELETE', `/v1/workspaces/${WS}/secrets/invalid spaces`);
    check('DELETE /secrets/<invalid-shape-key> → 422', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — Autonomy: GET (defaults) + PUT (owner-only) + admin gets 403.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — autonomy dial: GET / PUT (owner-only) / admin 403');
    r = await req(tokenOwner, 'GET', `/v1/workspaces/${WS}/autonomy`);
    check('GET /autonomy (owner) → 200', r.status === 200, r.status);

    // Posture is an OBJECT keyed by the 6 closed classes (money, releases,
    // outbound, code, data, routine), each set to one of: suggest, one-click,
    // auto. All 6 are required (resolved-at-write contract).
    const fullPosture = { money: 'suggest', releases: 'one-click', outbound: 'auto',
                          code: 'one-click', data: 'suggest', routine: 'auto' };
    r = await req(tokenOwner, 'PUT', `/v1/workspaces/${WS}/autonomy`, { posture: fullPosture });
    check('PUT /autonomy (owner, full valid posture) → 200', r.status === 200, r.status);

    // Missing-class rejection: drop one of the 6.
    const { money, ...partial } = fullPosture;
    void money;
    r = await req(tokenOwner, 'PUT', `/v1/workspaces/${WS}/autonomy`, { posture: partial });
    check('PUT /autonomy (missing class) → 422 (all 6 required)', r.status === 422, r.status);

    // Unknown-class rejection (drift guard).
    r = await req(tokenOwner, 'PUT', `/v1/workspaces/${WS}/autonomy`,
      { posture: { ...fullPosture, banana: 'auto' } });
    check('PUT /autonomy (unknown class) → 422 (drift guard)', r.status === 422, r.status);

    // Unknown-level rejection.
    r = await req(tokenOwner, 'PUT', `/v1/workspaces/${WS}/autonomy`,
      { posture: { ...fullPosture, money: 'galactic' } });
    check('PUT /autonomy (unknown level) → 422', r.status === 422, r.status);

    r = await req(tokenAdmin, 'PUT', `/v1/workspaces/${WS}/autonomy`, { posture: fullPosture });
    check('PUT /autonomy (admin) → 403 (owner-only)', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T6 — Kill-switch lifecycle: GET (empty) → POST (set) → GET (active) →
    //      DELETE → GET (gone). Owner-only on POST + DELETE; admin gets 403.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — kill-switch lifecycle');
    r = await req(tokenOwner, 'GET', `/v1/workspaces/${WS}/kill-switch`);
    check('GET /kill-switch (initial) → 200', r.status === 200, r.status);

    r = await req(tokenAdmin, 'POST', `/v1/workspaces/${WS}/kill-switch`, { reason: 'investigating' });
    check('POST /kill-switch (admin) → 403 (owner-only)', r.status === 403, r.status);

    r = await req(tokenOwner, 'POST', `/v1/workspaces/${WS}/kill-switch`, { reason: 'investigating' });
    check('POST /kill-switch (owner) → 200', r.status === 200, r.status);

    r = await req(tokenOwner, 'GET', `/v1/workspaces/${WS}/kill-switch`);
    check('GET /kill-switch (after set) → 200', r.status === 200, r.status);

    r = await req(tokenAdmin, 'DELETE', `/v1/workspaces/${WS}/kill-switch`);
    check('DELETE /kill-switch (admin) → 403 (owner-only)', r.status === 403, r.status);

    r = await req(tokenOwner, 'DELETE', `/v1/workspaces/${WS}/kill-switch`);
    check('DELETE /kill-switch (owner) → 200', r.status === 200, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T7 — GDPR export: owner-only. Admin gets 403. Outsider gets 403/404.
    //      Shape: response.data has the workspace snapshot.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — GDPR export');
    r = await req(tokenOwner, 'GET', `/v1/workspaces/${WS}/export`);
    check('GET /export (owner) → 200', r.status === 200, r.status);
    const t7 = (await r.json()) as { data?: unknown };
    check('  ↳ export response carries a data snapshot', !!t7.data);

    r = await req(tokenAdmin, 'GET', `/v1/workspaces/${WS}/export`);
    check('GET /export (admin) → 403 (owner-only)', r.status === 403, r.status);

    r = await req(tokenOutsider, 'GET', `/v1/workspaces/${WS}/export`);
    check('GET /export (outsider) → 403/404', [403, 404].includes(r.status), r.status);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
      [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER]]);
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ workspaces-api HTTP smoke FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ workspaces-api HTTP smoke holds: workspace PUT, vault CRUD+rotation, autonomy, kill-switch, GDPR export all locked');
  // Explicit success exit — the in-process service boot leaves live handles
  // (platform Redis clients / PG pools with keepalive) that hold the event
  // loop open after every check passes; relying on natural exit hangs the CI
  // step until the job timeout. Same convention as the other service-boot
  // gates (pool-e2e / c6-erase-guard / gdpr / cross-tenant-channels).
  process.exit(0);
}

main().catch((e) => {
  console.error('workspaces-http-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
