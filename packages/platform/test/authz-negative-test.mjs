#!/usr/bin/env node
// WS-ISO API authz gate test — proves requireRole() rejects cross-tenant and
// under-privileged access at the API layer (defense-in-depth above DB RLS).
// Exercises the real platform middleware against real membership data with mock
// req/res. Seeds via the superuser (workspaces are FORCEd RLS); runs requireRole
// through the platform Database (it reads non-FORCEd membership/identity tables).
//
// Usage: pnpm --filter @nomik/platform run test:authz
// Env: SUPERUSER_DATABASE_URL (seed/teardown), OWNER_DATABASE_URL (requireRole's db).

import pg from 'pg';
import { Database, requireRole, can, listWorkspaceOwners, silentLogger } from '@nomik/platform';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;

const WS_A = '33333333-3333-3333-3333-333333333333';
const WS_B = '44444444-4444-4444-4444-444444444444';
const EMAIL_A = 'authz-a@test.local';
const EMAIL_B = 'authz-b@test.local';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

// Drive a middleware to completion: resolves { status, nextCalled }.
function run(mw, userId, workspaceId) {
  return new Promise((resolve) => {
    let status = 200;
    const req = { user: { id: userId }, params: { id: workspaceId }, path: '/test', query: {}, body: {} };
    const res = {
      setHeader() {},
      status(c) {
        status = c;
        return this;
      },
      json() {
        resolve({ status, nextCalled: false });
      }
    };
    mw(req, res, () => resolve({ status, nextCalled: true }));
  });
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  const userA = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Authz A','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_A]
    )
  ).rows[0].id;
  const userB = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Authz B','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_B]
    )
  ).rows[0].id;

  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)
     AND id NOT IN (SELECT user_id FROM identity.principals WHERE user_id IS NOT NULL)`,
    [[userA, userB]]
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userA])).rows[0].id;
  const pB = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userB])).rows[0].id;

  // Bind app.current_workspace per-workspace before each INSERT so the
  // AFTER INSERT trigger `seed_oracle_quota` (migration 103, SECURITY DEFINER
  // as agentworkspace_app which is NOT bypassrls under D50) passes the
  // FORCE-RLS insert policy on workspace.oracle_quota. Production
  // workspaces-api sets the same GUC in its create path.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'authz-A',$2)
     ON CONFLICT (id) DO NOTHING`,
    [WS_A, userA]
  );
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_B]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'authz-B',$2)
     ON CONFLICT (id) DO NOTHING`,
    [WS_B, userB]
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner'),($3,$4,'owner')
     ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS_A, pA, WS_B, pB]
  );

  const db = new Database({ url: OWNER_URL }, silentLogger());
  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });

  check('owner A → member gate on A allows (next)', (await run(member, userA, WS_A)).nextCalled === true);
  let r = await run(member, userB, WS_A);
  check('user B → member gate on A denied 403 (cross-tenant)', r.status === 403 && r.nextCalled === false);

  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'member')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role='member'`,
    [WS_A, pB]
  );
  check('member B → member gate on A now allows (next)', (await run(member, userB, WS_A)).nextCalled === true);
  r = await run(owner, userB, WS_A);
  check('member B → owner gate on A denied 403 (role floor)', r.status === 403 && r.nextCalled === false);

  // ── can(principal, primitive, ctx) — the parity contract (D8) ─────────────────
  // Same gate for humans and agents. Cross-tenant + role-floor + human-only floor.
  const humanA = { id: pA, type: 'human', userId: userA };
  const humanB = { id: pB, type: 'human', userId: userB }; // also a 'member' of A (above)
  // An agent principal scoped to A with a capability subset (its toolset).
  const agentInA = {
    id: '99999999-9999-9999-9999-999999999999',
    type: 'agent',
    agentId: 'aaaaaaaa-1111-1111-1111-111111111111',
    workspaceId: WS_A,
    capabilities: ['workspace.update', 'approval.resolve', 'member.invite']
  };

  check('can: owner-A on workspace.update in A → true', await can(db, humanA, 'workspace.update', { workspaceId: WS_A }));
  check('can: owner-A on workspace.update in B → false (cross-tenant)', !(await can(db, humanA, 'workspace.update', { workspaceId: WS_B })));
  check('can: owner-A on workspace.delete in A → true (owner)', await can(db, humanA, 'workspace.delete', { workspaceId: WS_A }));
  check('can: member-B on workspace.update in A → false (admin floor)', !(await can(db, humanB, 'workspace.update', { workspaceId: WS_A })));
  check('can: member-B on workspace.delete in A → false (owner floor)', !(await can(db, humanB, 'workspace.delete', { workspaceId: WS_A })));

  check('can: agent-in-A on workspace.update in A (has capability) → true', await can(db, agentInA, 'workspace.update', { workspaceId: WS_A }));
  check('can: agent-in-A on workspace.update in B → false (cross-tenant)', !(await can(db, agentInA, 'workspace.update', { workspaceId: WS_B })));
  check('can: agent-in-A on approval.resolve in A → false (human-only floor)', !(await can(db, agentInA, 'approval.resolve', { workspaceId: WS_A })));
  check('can: agent-in-A on member.remove (no capability) → false', !(await can(db, agentInA, 'member.remove', { workspaceId: WS_A })));

  // ── can() parity (D8 acceptance #3) — same decision for equivalent inputs ─────
  // For a non-humanOnly primitive, an authorized human and an agent-with-capability
  // must return the same decision (true). Cross-tenant + missing-auth pairs must
  // both return false. Humanly-only primitives are intentionally asymmetric (the
  // human-only floor) and covered separately above.
  async function parity(label, p1, p2, primitive, ctx, expected) {
    const a = await can(db, p1, primitive, ctx);
    const b = await can(db, p2, primitive, ctx);
    check(`parity: ${label} → both ${expected} (human=${a}, agent=${b})`, a === b && a === expected);
  }
  await parity('workspace.update in A (both authorized)', humanA, agentInA, 'workspace.update', { workspaceId: WS_A }, true);
  await parity('workspace.update in B (both cross-tenant)', humanA, agentInA, 'workspace.update', { workspaceId: WS_B }, false);
  await parity('member.remove in A (neither authorized)', humanB, agentInA, 'member.remove', { workspaceId: WS_A }, false);

  // ── Last-owner floor (D7/D4 acceptance #2) — a workspace can have ≥2 owners,
  // and removing the LAST owner is blocked. listWorkspaceOwners is the platform
  // primitive controllers use to enforce the floor; the reject-on-delete itself
  // lives in workspaces-api. We prove the primitive returns the right state
  // through the full lifecycle (2 owners → drop one → 1 owner → that one is last).
  await su.query(
    `UPDATE workspace.workspace_members SET role='owner' WHERE workspace_id=$1 AND principal_id=$2`,
    [WS_A, pB]
  );
  let owners = await listWorkspaceOwners(db, WS_A);
  check('floor: WS_A admits ≥2 owners (pA + pB)', owners.length === 2 && owners.includes(pA) && owners.includes(pB));

  await su.query(`DELETE FROM workspace.workspace_members WHERE workspace_id=$1 AND principal_id=$2`, [WS_A, pB]);
  owners = await listWorkspaceOwners(db, WS_A);
  check('floor: after removing a non-last owner, 1 owner remains', owners.length === 1 && owners[0] === pA);
  check('floor: remaining sole owner is detected as the LAST (would block removal)', owners.length === 1 && owners[0] === pA);

  // ── FIX-2 P0-1 / F4 — seat-count quota cross-tenant probe ────────────────────
  // Before migration 090, workspace_members was ENABLEd-not-FORCEd: the app role
  // (`agentworkspace`) owned the table and bypassed RLS, so `count(*) FROM
  // workspace.workspace_members` under workspace-context=A returned the GLOBAL
  // member count (every member of every workspace). The quota gate then 402'd
  // every free-tier workspace as if it had max_seats exceeded. Migration 090
  // FORCEs RLS + the workspaceRoutes countMembers closure now also adds an
  // explicit WHERE workspace_id = $1 — defense in depth.
  //
  // Seed 5 extra members in WS_B; assert that a count from WS_A's context
  // returns only WS_A's members (pre-fix: returned 5 + WS_A's count).
  const extraPrincipalIds = [];
  for (let i = 0; i < 5; i++) {
    const email = `authz-bulk-${i}@test.local`;
    const { rows: [u] } = await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,$2,'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [email, `Bulk ${i}`],
    );
    const { rows: [pp] } = await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, $2)
       ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING id`,
      [u.id, `Bulk ${i}`],
    );
    extraPrincipalIds.push({ user: u.id, principal: pp.id, email });
    await su.query(
      `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'member')
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
      [WS_B, pp.id],
    );
  }

  // Sanity: superuser sees ALL members (RLS-bypass for postgres). Confirms seed worked.
  const allB = await su.query(`SELECT count(*)::int n FROM workspace.workspace_members WHERE workspace_id = $1`, [WS_B]);
  check('seat-count seed: WS_B has 6 members (1 owner + 5 bulk-seeded)', allB.rows[0].n === 6);

  // Now run the same count from a workspace-bound connection — what the running
  // service does under workspaceContext. This is the exact bug surface from F4:
  // the count below MUST come back as WS_A's count, not the global count.
  const countClient = await db.getClient();
  try {
    await countClient.query(`SELECT set_config('app.current_workspace', $1, false)`, [WS_A]);
    // Form 1 — the controller's now-explicit form (defense-in-depth).
    const r1 = await countClient.query(
      `SELECT count(*)::int AS n FROM workspace.workspace_members WHERE workspace_id = $1`,
      [WS_A],
    );
    check('cross-tenant count: WS_A members with WHERE clause = 1', r1.rows[0].n === 1);
    // Form 2 — the bare count (pre-FIX-2 buggy form). With FORCE RLS now on
    // workspace_members AND the workspace-context=A binding, the count must STILL
    // be 1 — proves the RLS gate alone is sufficient even if a future caller
    // forgets the WHERE predicate.
    const r2 = await countClient.query(
      `SELECT count(*)::int AS n FROM workspace.workspace_members`,
    );
    check('cross-tenant count: WS_A bare count under FORCEd RLS = 1 (no global bleed)', r2.rows[0].n === 1);
  } finally {
    await countClient.query(`SELECT set_config('app.current_workspace', '', false)`);
    countClient.release();
  }

  await db.close();
  for (const x of extraPrincipalIds) {
    await su.query(`DELETE FROM workspace.workspace_members WHERE principal_id=$1`, [x.principal]);
    await su.query(`DELETE FROM identity.principals WHERE id=$1`, [x.principal]);
    await su.query(`DELETE FROM auth.users WHERE id=$1`, [x.user]);
  }
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ API authz gate FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ API authz gate holds: cross-tenant + under-privileged access denied 403');
}

main().catch((e) => {
  console.error('authz-negative-test error:', e.message);
  process.exit(1);
});
