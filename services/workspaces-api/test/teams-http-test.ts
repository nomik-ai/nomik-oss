#!/usr/bin/env tsx
// workspaces-api Teams HTTP smoke — first coverage of the team module's 8
// endpoints. Routes ARE mounted at /v1/teams (server.ts line 496) but had
// ZERO test coverage before this file. Per the audit, every endpoint:
//
//   - POST   /v1/teams                          (create)
//   - GET    /v1/teams                          (list user's teams)
//   - GET    /v1/teams/:id                      (read + members + role)
//   - PUT    /v1/teams/:id                      (update; owner/admin only)
//   - DELETE /v1/teams/:id                      (delete; owner only)
//   - POST   /v1/teams/:id/members              (add; owner/admin only)
//   - PUT    /v1/teams/:id/members/:memberId    (role; owner/admin only)
//   - DELETE /v1/teams/:id/members/:memberId    (remove; owner/admin; can't
//                                                remove the team owner)
//
// Pattern mirrors connectors-test.ts: in-process WorkspaceServiceApp boot
// on a random port, real Postgres seed via SUPERUSER, JWT minted in-process.
//
// Usage: pnpm --filter @agentworkspace/workspaces-api run test:teams
// Env:   SUPERUSER_DATABASE_URL (seed/teardown).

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

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const EMAIL_OWNER = 'teams-owner@test.local';
const EMAIL_ADMIN = 'teams-admin@test.local';
const EMAIL_OUTSIDER = 'teams-outsider@test.local';
const EMAIL_INVITEE = 'teams-invitee@test.local';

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

  // Clean prior fixture leftovers. team.teams CASCADE drops team_members.
  // Migration 138: teams.owner_id + team_members.user_id reference
  // identity.principals(id), so the cleanup walks users → principals → teams.
  await su.query(
    `DELETE FROM team.teams WHERE owner_id IN
       (SELECT p.id FROM identity.principals p
          JOIN auth.users u ON u.id = p.user_id WHERE u.email = ANY($1))`,
    [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER]],
  );
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
    [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER, EMAIL_INVITEE]]);

  // Seed three users. Owner + Admin will collaborate on Team 1; Outsider has
  // no membership — used for 404/403 tests. Invitee is the email we add via
  // POST /members to verify the add-flow round-trips.
  // Each user also gets a human principal row up front (ON CONFLICT-safe with
  // the auth middleware's on-demand creation) — the raw-SQL sites below must
  // write PRINCIPAL ids into team_members.user_id post-migration-138.
  const userIds: Record<string, string> = {};
  const principalIds: Record<string, string> = {};
  for (const email of [EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER, EMAIL_INVITEE]) {
    const r = await su.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash, is_active)
       VALUES ($1, $1, 'x', true) RETURNING id`,
      [email],
    );
    userIds[email] = r.rows[0].id;
    const p = await su.query<{ id: string }>(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
      [userIds[email], email],
    );
    principalIds[email] = p.rows[0].id;
  }

  // Boot workspaces-api in-process.
  const { WorkspaceServiceApp } = await import('../src/server');
  const svc = new WorkspaceServiceApp();
  await svc.initialize();
  const server = nodeHttp.createServer(svc.getApp());
  await new Promise<void>((r) => server.listen(0, () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}/v1/teams`;

  const tokenOwner = mint(userIds[EMAIL_OWNER], EMAIL_OWNER);
  const tokenAdmin = mint(userIds[EMAIL_ADMIN], EMAIL_ADMIN);
  const tokenOutsider = mint(userIds[EMAIL_OUTSIDER], EMAIL_OUTSIDER);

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
    // ────────────────────────────────────────────────────────────────────────
    // T1 — Anon baselines on every endpoint (401).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT1 — anon → 401 on every /v1/teams* surface');
    check('anon POST /v1/teams → 401', (await req(null, 'POST', '', { name: 'x' })).status === 401);
    check('anon GET  /v1/teams → 401', (await req(null, 'GET', '')).status === 401);
    check('anon GET  /v1/teams/<id> → 401', (await req(null, 'GET', '/00000000-0000-0000-0000-000000000000')).status === 401);
    check('anon PUT  /v1/teams/<id> → 401', (await req(null, 'PUT', '/00000000-0000-0000-0000-000000000000', { name: 'y' })).status === 401);
    check('anon DELETE /v1/teams/<id> → 401', (await req(null, 'DELETE', '/00000000-0000-0000-0000-000000000000')).status === 401);

    // ────────────────────────────────────────────────────────────────────────
    // T2 — Create: happy + 422 missing name.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT2 — create: happy + 422');
    let r = await req(tokenOwner, 'POST', '', { name: 'Engineering', description: 'platform team' });
    check('POST /v1/teams (valid) → 201', r.status === 201, r.status);
    const t2 = (await r.json()) as { data?: { team?: { id: string; name: string; owner_id?: string } } };
    check('response carries team.id', !!t2.data?.team?.id);
    check('team.name round-trips', t2.data?.team?.name === 'Engineering');
    const teamId = t2.data!.team!.id;

    r = await req(tokenOwner, 'POST', '', { name: '   ' });
    check('POST /v1/teams (whitespace name) → 422', r.status === 422, r.status);
    r = await req(tokenOwner, 'POST', '', {});
    check('POST /v1/teams (no name) → 422', r.status === 422, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T3 — List: owner sees own team; outsider sees empty.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT3 — list: owner sees own team; outsider sees empty');
    r = await req(tokenOwner, 'GET', '');
    const t3a = (await r.json()) as { data?: { teams: Array<{ id: string }> } };
    check('GET /v1/teams (owner) → 200', r.status === 200, r.status);
    check('  ↳ owner list contains the new team',
      (t3a.data?.teams ?? []).some((t) => t.id === teamId));

    r = await req(tokenOutsider, 'GET', '');
    const t3b = (await r.json()) as { data?: { teams: Array<{ id: string }> } };
    check('GET /v1/teams (outsider) → 200', r.status === 200, r.status);
    check('  ↳ outsider list does NOT contain the team',
      !(t3b.data?.teams ?? []).some((t) => t.id === teamId));

    // ────────────────────────────────────────────────────────────────────────
    // T4 — Get-by-id: owner gets 200 with members+role; outsider gets 404
    //      (404 masks 403 on purpose — non-members can't probe team existence).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT4 — get-by-id: owner 200 / outsider 404');
    r = await req(tokenOwner, 'GET', `/${teamId}`);
    check('GET /v1/teams/<id> (owner) → 200', r.status === 200, r.status);
    const t4 = (await r.json()) as { data?: { team?: { id: string }; members?: unknown[]; role?: string } };
    check('  ↳ payload has team + members + role', !!t4.data?.team && Array.isArray(t4.data?.members) && t4.data?.role === 'owner');

    r = await req(tokenOutsider, 'GET', `/${teamId}`);
    check('GET /v1/teams/<id> (outsider) → 404 (existence-masking)', r.status === 404, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T5 — Add member (owner adds invitee + admin); 422 on missing email;
    //      409 on duplicate email; 403 when outsider tries.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT5 — add member: 201 / 422 / 409 / 403');
    r = await req(tokenOwner, 'POST', `/${teamId}/members`, { email: EMAIL_INVITEE, role: 'member' });
    check('POST /<id>/members (owner, valid) → 201', r.status === 201, r.status);
    const t5 = (await r.json()) as { data?: { member?: { id: string; email: string } } };
    check('  ↳ response carries member.id + email', !!t5.data?.member?.id && t5.data?.member?.email === EMAIL_INVITEE);
    const memberId = t5.data!.member!.id;

    // Promote ADMIN as a real member so T6/T7 (admin-only role mutations)
    // have a non-owner caller to exercise.
    //
    // 🚨 PRODUCT GAP (discovered 2026-05-24 during this test's first run):
    // addMember inserts with status='invited' + user_id=NULL, AND there is
    // NO code path anywhere in the codebase that ever activates that row
    // (no /invite-accept controller, no migration, no trigger). So in prod
    // today, every invited team member is DEAD-ON-ARRIVAL — they can
    // never act in any team-role capacity because getMemberRole requires
    // user_id IS NOT NULL AND status='active'. The whole admin/member
    // permission system on teams is currently unreachable. Filed as a
    // separate ticket; this test simulates the missing accept flow via
    // SQL so the role assertions below actually exercise the gate.
    r = await req(tokenOwner, 'POST', `/${teamId}/members`, { email: EMAIL_ADMIN, role: 'admin' });
    check('POST /<id>/members (owner adds admin) → 201', r.status === 201, r.status);
    // PROVE the gap: at this point, the admin token CANNOT act as admin —
    // the row exists but isn't accept-linked. Locks the gap in the test
    // suite so any future invite-accept implementation has to update this
    // assertion (passing the gate without SQL fixup) before merging.
    const preAccept = await req(tokenAdmin, 'PUT', `/${teamId}`, { name: 'admin-attempt' });
    check(`PROOF OF GAP: admin token can't act before SQL-simulated accept → ${preAccept.status} (expect 403, since invited row has user_id=NULL)`,
      preAccept.status === 403, preAccept.status);
    // Simulate accept: set user_id + status='active' so getMemberRole finds the
    // row. user_id references identity.principals (migration 138) — the
    // PRINCIPAL id, not the auth.users id.
    await su.query(
      `UPDATE team.team_members SET user_id = $1, status = 'active'
       WHERE team_id = $2 AND email = $3`,
      [principalIds[EMAIL_ADMIN], teamId, EMAIL_ADMIN],
    );

    r = await req(tokenOwner, 'POST', `/${teamId}/members`, { role: 'member' });
    check('POST /<id>/members (no email) → 422', r.status === 422, r.status);

    r = await req(tokenOwner, 'POST', `/${teamId}/members`, { email: EMAIL_INVITEE });
    check('POST /<id>/members (duplicate email) → 409 MEMBER_EXISTS', r.status === 409, r.status);

    r = await req(tokenOutsider, 'POST', `/${teamId}/members`, { email: 'whoever@test.local' });
    check('POST /<id>/members (outsider) → 403', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T6 — Update member role: admin promotes member→admin (200); invalid
    //      role → 422; outsider → 403.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT6 — update member role: 200 / 422 / 403');
    r = await req(tokenAdmin, 'PUT', `/${teamId}/members/${memberId}`, { role: 'admin' });
    check('PUT /<id>/members/<mid> (admin caller, valid role) → 200', r.status === 200, r.status);

    r = await req(tokenAdmin, 'PUT', `/${teamId}/members/${memberId}`, { role: 'galactic-emperor' });
    check('PUT /<id>/members/<mid> (invalid role) → 422', r.status === 422, r.status);

    r = await req(tokenOutsider, 'PUT', `/${teamId}/members/${memberId}`, { role: 'member' });
    check('PUT /<id>/members/<mid> (outsider) → 403', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T7 — Update team metadata: admin (200), outsider (403).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT7 — update team metadata: admin 200 / outsider 403');
    r = await req(tokenAdmin, 'PUT', `/${teamId}`, { name: 'Engineering Renamed', description: 'now polished' });
    check('PUT /v1/teams/<id> (admin) → 200', r.status === 200, r.status);

    r = await req(tokenOutsider, 'PUT', `/${teamId}`, { name: 'hijacked' });
    check('PUT /v1/teams/<id> (outsider) → 403', r.status === 403, r.status);

    // ────────────────────────────────────────────────────────────────────────
    // T8 — Remove member: admin removes invitee (200); removing OWNER → 404
    //      (the repo returns false for the owner so the controller surfaces
    //      404 "Member not found (or is the owner)" — both the safe and the
    //      documented behavior).
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT8 — remove member: 200 + owner-protection');
    r = await req(tokenAdmin, 'DELETE', `/${teamId}/members/${memberId}`);
    check('DELETE /<id>/members/<invitee> (admin) → 200', r.status === 200, r.status);

    // Find the OWNER's member row id (it was auto-created on team create).
    // user_id holds the owner's PRINCIPAL id post-migration-138.
    const ownerMember = await su.query<{ id: string }>(
      `SELECT id FROM team.team_members WHERE team_id = $1 AND user_id = $2`,
      [teamId, principalIds[EMAIL_OWNER]],
    );
    check('owner has a team_members row', ownerMember.rows.length === 1);
    if (ownerMember.rows.length === 1) {
      r = await req(tokenAdmin, 'DELETE', `/${teamId}/members/${ownerMember.rows[0].id}`);
      check('DELETE /<id>/members/<OWNER> (admin tries) → 404 (owner-protected)', r.status === 404, r.status);
    }

    // ────────────────────────────────────────────────────────────────────────
    // T9 — Delete team: only owner can; admin → 403; owner → 200; team gone.
    // ────────────────────────────────────────────────────────────────────────
    console.log('\nT9 — delete team: admin 403 / owner 200');
    r = await req(tokenAdmin, 'DELETE', `/${teamId}`);
    check('DELETE /v1/teams/<id> (admin) → 403', r.status === 403, r.status);

    r = await req(tokenOwner, 'DELETE', `/${teamId}`);
    check('DELETE /v1/teams/<id> (owner) → 200', r.status === 200, r.status);

    // Verify CASCADE: team_members row is gone with the team.
    const afterDelete = await su.query(`SELECT 1 FROM team.teams WHERE id = $1`, [teamId]);
    check('team row removed', afterDelete.rows.length === 0);
    const orphanMembers = await su.query(`SELECT 1 FROM team.team_members WHERE team_id = $1`, [teamId]);
    check('team_members CASCADE-deleted with the team', orphanMembers.rows.length === 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await su.query(
      `DELETE FROM team.teams WHERE owner_id IN
         (SELECT id FROM auth.users WHERE email = ANY($1))`,
      [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER]],
    );
    await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`,
      [[EMAIL_OWNER, EMAIL_ADMIN, EMAIL_OUTSIDER, EMAIL_INVITEE]]);
    await su.end();
  }

  if (failures > 0) {
    console.error(`\n❌ Teams HTTP smoke FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ Teams HTTP smoke holds: all 8 endpoints + auth + validation + cascade locked');
  // Explicit success exit — the in-process service boot leaves live handles
  // (platform Redis clients / PG pools with keepalive) that hold the event
  // loop open after every check passes; relying on natural exit hangs the CI
  // step until the job timeout. Same convention as the other service-boot
  // gates (pool-e2e / c6-erase-guard / gdpr / cross-tenant-channels).
  process.exit(0);
}

main().catch((e) => {
  console.error('teams-http-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
