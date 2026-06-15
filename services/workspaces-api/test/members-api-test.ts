#!/usr/bin/env tsx
// WS-ISO members API HTTP integration test — boots workspaces-api in-process and
// exercises the full route stack (auth + requireRole + RLS + repo + D4 floor).
// Locks the GET=member / writes=admin split (members can read the roster, only
// admins/owners can write) and the human-only floor 409 on last-owner demote/remove.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:members
// Env: SUPERUSER_DATABASE_URL (seed/teardown). Test mints its own RS256 keypair in-process so
// it doesn't depend on a real signing key being configured in the environment.

import pg from 'pg';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import http from 'http';

// Generate a fresh RS256 keypair for this test run, publish the public key via the env so the
// platform's `verifyJwt` picks it up, and sign every minted token with the private key.
const { privateKey: TEST_PRIVATE_KEY, publicKey: TEST_PUBLIC_KEY } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.JWT_PUBLIC_KEY = TEST_PUBLIC_KEY;

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PG_PORT}/${DB}`;

const WS = '88888888-8888-8888-8888-888888888888';
const EMAIL_OWNER1 = 'mapi-owner1@test.local';
const EMAIL_OWNER2 = 'mapi-owner2@test.local';
const EMAIL_MEMBER = 'mapi-member@test.local';
const EMAIL_OUTSIDER = 'mapi-outsider@test.local';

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
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m', jwtid: `test-sess-${userId}` },
  );

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean any prior fixture leftovers (cascades the workspace through workspace_members etc.).
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
    [[EMAIL_OWNER1, EMAIL_OWNER2, EMAIL_MEMBER, EMAIL_OUTSIDER]]);

  // Seed users
  const userIds: Record<string, string> = {};
  for (const email of [EMAIL_OWNER1, EMAIL_OWNER2, EMAIL_MEMBER, EMAIL_OUTSIDER]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [email],
    );
    userIds[email] = r.rows[0].id;
  }

  // Lazy-mint principals for those users
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)
     AND id NOT IN (SELECT user_id FROM identity.principals WHERE user_id IS NOT NULL)`,
    [Object.values(userIds)],
  );
  const pIds: Record<string, string> = {};
  for (const email of Object.keys(userIds)) {
    const r = await su.query<{ id: string }>(
      `SELECT id FROM identity.principals WHERE user_id = $1`,
      [userIds[email]],
    );
    pIds[email] = r.rows[0].id;
  }

  // Workspace owned by owner1 (PostgresWorkspaceRepository auto-seeds owner_id row via migration 005,
  // but we're inserting directly so we add the membership rows explicitly).
  // Bind app.current_workspace before insert so the AFTER INSERT trigger
  // `seed_oracle_quota` (migration 103, SECURITY DEFINER as agentworkspace_app
  // which is not bypassrls under CI's D50 lockdown) passes the FORCE-RLS
  // insert policy on workspace.oracle_quota.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)`,
    [WS, 'mapi-ws', userIds[EMAIL_OWNER1]],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES
       ($1, $2, 'owner'), ($1, $3, 'owner'), ($1, $4, 'member')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [WS, pIds[EMAIL_OWNER1], pIds[EMAIL_OWNER2], pIds[EMAIL_MEMBER]],
  );
  // Bump the test workspace to a plan with room beyond the 3 seeded members.
  // free.max_seats=3 (packages/platform/src/quotas/index.ts:58); the test's
  // "POST add valid member → 201" would otherwise 402-plan-limit on the 4th
  // seat. The platform's requireQuota gate reads `workspaces.quota_tier`
  // directly (PostgresBillingRepository keeps it in sync with billing.subscription
  // via the Stripe webhook). The test seeds workspaces directly, so set the
  // column outright — pro.max_seats=20 leaves plenty of room for the add/remove
  // dance and keeps the seat-quota path live as a regression elsewhere.
  await su.query(`UPDATE workspace.workspaces SET quota_tier = 'pro' WHERE id = $1`, [WS]);

  // Tokens
  const tokenOwner = mint(userIds[EMAIL_OWNER1], EMAIL_OWNER1);
  const tokenMember = mint(userIds[EMAIL_MEMBER], EMAIL_MEMBER);
  const tokenOutsider = mint(userIds[EMAIL_OUTSIDER], EMAIL_OUTSIDER);

  // Boot the app in-process on a random port
  const { WorkspaceServiceApp } = await import('../src/server');
  const svc = new WorkspaceServiceApp();
  await svc.initialize();
  const server = http.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/v1/workspaces/${WS}`;

  const req = async (token: string, method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });

  try {
    // — Reads —
    let r = await req(tokenMember, 'GET', '/members');
    check('member can GET roster (200)', r.status === 200);
    const roster = (await r.json()) as { data: { members: unknown[] } };
    check(
      'roster includes the 3 seeded human principals',
      Array.isArray(roster.data?.members) && roster.data.members.length >= 3,
    );

    r = await req(tokenOutsider, 'GET', '/members');
    check('outsider GET roster denied (403)', r.status === 403);

    // — Writes by member denied —
    r = await req(tokenMember, 'POST', '/members', { email: EMAIL_OUTSIDER, role: 'member' });
    check('member POST denied (403)', r.status === 403);

    r = await req(tokenMember, 'PATCH', `/members/${pIds[EMAIL_OWNER2]}`, { role: 'member' });
    check('member PATCH denied (403)', r.status === 403);

    r = await req(tokenMember, 'DELETE', `/members/${pIds[EMAIL_OWNER2]}`);
    check('member DELETE denied (403)', r.status === 403);

    // — Writes by owner —
    // NEXT-3 Surface 4 (migration 100) — POST /members for an email with no
    // matching auth.users row now creates a pending invitation token rather
    // than 404'ing. Returns 202 with `{ pending: true, invitedEmail, expiresAt }`.
    // The test originally locked the pre-invite-token 404 behavior; updated
    // to the invitation-flow contract.
    r = await req(tokenOwner, 'POST', '/members', { email: 'unknown@nowhere.local', role: 'member' });
    check('owner POST unknown email → 202 pending-invite', r.status === 202);
    const inviteBody = (await r.clone().json()) as { data?: { pending?: boolean; invitedEmail?: string } };
    check('invite payload carries { pending: true, invitedEmail }',
      inviteBody.data?.pending === true && inviteBody.data?.invitedEmail === 'unknown@nowhere.local');

    r = await req(tokenOwner, 'POST', '/members', { email: EMAIL_OUTSIDER, role: 'member' });
    check('owner POST add valid member → 201', r.status === 201);

    r = await req(tokenOwner, 'PATCH', `/members/${pIds[EMAIL_OWNER2]}`, { role: 'admin' });
    check('owner PATCH demote 2nd owner → 200', r.status === 200);

    // Only owner1 is owner now → demoting/removing them hits D4 floor (409).
    r = await req(tokenOwner, 'PATCH', `/members/${pIds[EMAIL_OWNER1]}`, { role: 'member' });
    check('owner PATCH demote last owner → 409', r.status === 409);

    r = await req(tokenOwner, 'DELETE', `/members/${pIds[EMAIL_OWNER1]}`);
    check('owner DELETE last owner → 409', r.status === 409);

    r = await req(tokenOwner, 'DELETE', `/members/${pIds[EMAIL_OUTSIDER]}`);
    check('owner DELETE non-owner → 200', r.status === 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  // Teardown
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
    [[EMAIL_OWNER1, EMAIL_OWNER2, EMAIL_MEMBER, EMAIL_OUTSIDER]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ members API: ${failures} assertion(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ members API gates + D4 floor hold');
  // WorkspaceServiceApp.initialize() spins up lingering background subscribers
  // (cost consumer, NATS account backfill, automation runner). They keep the
  // event loop alive past the test's last assertion, so without an explicit
  // exit the process hangs until SIGTERM. Mirror the pattern used by
  // /tmp/qa-vault-e2e.mjs and the platform tests — exit clean on success.
  process.exit(0);
}

main().catch((e) => {
  console.error('members-api-test error:', e);
  process.exit(1);
});
