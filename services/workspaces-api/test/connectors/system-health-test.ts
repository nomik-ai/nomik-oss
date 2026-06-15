#!/usr/bin/env tsx
// WS-CONNECTORS Phase E (C9) — /system-health endpoint shape gate.
//
// Boots WorkspaceServiceApp in-process WITHOUT NATS_OPERATOR_SEED so
// the pool is null and the endpoint returns the degraded shape with a
// reason string. Locks the response envelope the console TriggersTab
// chip renders on.
//
// Cases (6):
//   ✓ no auth → 401
//   ✓ authed but no pool → 200 with attached=false + reason
//   ✓ response has pool / stream / consumer top-level keys
//   ✓ outsider (non-member) → 403
//   ✓ unknown workspace → 403 (workspaceContext membership check)
//   ✓ response is application/json (not problem+json)
//
// Pool-attached path (attached=true + JS stream info) is exercised by
// pool-e2e end-to-end; this test only locks the degraded-mode shape.

import pg from 'pg';
import crypto from 'crypto';
import http from 'http';
import jwt from 'jsonwebtoken';

const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;
process.env.JWT_PRIVATE_KEY = TEST_PRIVATE_KEY;
process.env.NODE_ENV = 'test';
process.env.REDIS_DENYLIST_DISABLED = 'true';
if (!process.env.PLATFORM_VAULT_KEY) {
  process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0xc9).toString('base64');
}
// Intentionally DO NOT set NATS_OPERATOR_SEED — we want the degraded path.
delete process.env.NATS_OPERATOR_SEED;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const WS = 'c9c9c9c9-1111-4222-8333-444455556666';
const WS_OUTSIDER = 'c9c9c9c9-1111-4222-8333-aaaaaaaaaaaa';
const EMAIL_MEMBER = 'c9-system-health-member@test.local';
const EMAIL_OUTSIDER = 'c9-system-health-outsider@test.local';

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

let failures = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

async function main(): Promise<void> {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  let server: http.Server | null = null;
  let svc: { initialize: () => Promise<void>; getApp: () => any; shutdown?: () => Promise<void> } | null = null;

  try {
    await su.query(`DELETE FROM workspace.workspaces WHERE id IN ($1, $2)`, [WS, WS_OUTSIDER]);
    await su.query(`DELETE FROM auth.users WHERE email IN ($1, $2)`, [EMAIL_MEMBER, EMAIL_OUTSIDER]);

    const seedUser = async (email: string): Promise<{ userId: string; principalId: string }> => {
      const u = await su.query<{ id: string }>(
        `INSERT INTO auth.users (email, display_name, password_hash, is_active)
         VALUES ($1, $1, 'x', true) RETURNING id`,
        [email],
      );
      const userId = u.rows[0]!.id;
      const p = await su.query<{ id: string }>(
        `INSERT INTO identity.principals (type, user_id, display_name)
         VALUES ('human', $1, $2)
         ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
         RETURNING id`,
        [userId, email],
      );
      return { userId, principalId: p.rows[0]!.id };
    };

    const member = await seedUser(EMAIL_MEMBER);
    const outsider = await seedUser(EMAIL_OUTSIDER);

    // Member's workspace.
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspaces (id, name, owner_id)
       VALUES ($1, $2, $3)`,
      [WS, `c9-test-${WS.slice(-8)}`, member.userId],
    );
    await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1, $2, 'owner')
       ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
      [WS, member.principalId],
    );
    await su.query(`SELECT set_config('app.current_workspace', '', false)`);

    const memberToken = mint(member.userId, EMAIL_MEMBER);
    const outsiderToken = mint(outsider.userId, EMAIL_OUTSIDER);

    const { WorkspaceServiceApp } = await import('../../src/server');
    svc = new WorkspaceServiceApp() as unknown as typeof svc;
    await svc!.initialize();
    server = http.createServer(svc!.getApp());
    await new Promise<void>((resolve) => server!.listen(0, () => resolve()));
    const port = (server!.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/v1/workspaces/${WS}/connectors/system-health`;

    // ── 1. No auth → 401 ────────────────────────────────────────────────────
    const r1 = await fetch(url);
    check(`no auth → 401 (got ${r1.status})`, r1.status === 401);

    // ── 2-3. Member auth → 200 + degraded shape ─────────────────────────────
    const r2 = await fetch(url, { headers: { authorization: `Bearer ${memberToken}` } });
    check(`member → 200 (got ${r2.status})`, r2.status === 200);
    check('member → response content-type=application/json',
      (r2.headers.get('content-type') ?? '').startsWith('application/json'));
    const body = await r2.json() as { data?: { pool?: { attached?: boolean; reason?: string }; stream?: unknown; consumer?: unknown } };
    check('response has data.pool / data.stream / data.consumer',
      'pool' in (body.data ?? {}) && 'stream' in (body.data ?? {}) && 'consumer' in (body.data ?? {}),
      Object.keys(body.data ?? {}),
    );
    check('no pool wired → pool.attached === false', body.data?.pool?.attached === false, body.data?.pool);
    check('no pool wired → pool.reason carries the diagnostic',
      typeof body.data?.pool?.reason === 'string' && body.data!.pool!.reason!.length > 0,
      body.data?.pool?.reason);

    // ── 4. Outsider → 403 (workspaceContext membership check) ──────────────
    const r3 = await fetch(url, { headers: { authorization: `Bearer ${outsiderToken}` } });
    check(`outsider → 403 (got ${r3.status})`, r3.status === 403);

    // ── 5. Unknown workspace → 403 ──────────────────────────────────────────
    const unknownUrl = `http://127.0.0.1:${port}/v1/workspaces/${WS_OUTSIDER}/connectors/system-health`;
    const r4 = await fetch(unknownUrl, { headers: { authorization: `Bearer ${memberToken}` } });
    check(`unknown workspace → 403 (got ${r4.status})`, r4.status === 403);

    if (failures === 0) console.log('\n✅ system-health: all checks passed');
    else { console.error(`\n❌ ${failures} check(s) failed`); process.exitCode = 1; }
  } finally {
    server?.close();
    await svc?.shutdown?.().catch(() => undefined);
    await su.query(`DELETE FROM workspace.workspaces WHERE id IN ($1, $2)`, [WS, WS_OUTSIDER]).catch(() => undefined);
    await su.query(`DELETE FROM auth.users WHERE email IN ($1, $2)`, [EMAIL_MEMBER, EMAIL_OUTSIDER]).catch(() => undefined);
    await su.end();
  }
}

// Explicit exit AFTER the finally-teardown resolves — WorkspaceServiceApp's
// shutdown leaves live handles that keep the event loop alive, so relying on
// natural exit hangs the gate after all checks pass (same convention as
// pool-e2e / the gdpr + cross-tenant gates).
main().then(
  () => process.exit(process.exitCode ?? 0),
  (err) => {
    console.error('fatal:', err);
    process.exit(1);
  },
);
