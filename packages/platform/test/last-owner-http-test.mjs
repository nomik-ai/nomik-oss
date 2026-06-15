#!/usr/bin/env node
// WS-ISO acceptance bullet #2 — HTTP-shaped "remove last owner" reject path.
//
// authz-negative-test.mjs already proves the `listWorkspaceOwners` PRIMITIVE +
// the repo's LastOwnerRemovalError throw. This test goes one layer up: it
// proves the **route mounts** the floor and the controller surfaces it as a
// 409, not a 200 — the exact regression class the gap audit flagged.
//
// Boots ONLY workspaces-api (port 3103) with a known JWT keypair; seeds
// workspace + ONE owner via superuser pg; mints that owner's JWT; calls
// DELETE /v1/workspaces/:id/members/:principalId; asserts the response is
// 409 (not 200) AND the owner is still on the workspace afterward.
//
// Usage: pnpm --filter @nomik/platform run test:last-owner-http
// Env:   JWT_PRIVATE_KEY (PEM, same keypair workspaces-api was booted with)
//        WORKSPACES_URL (default http://localhost:3103)
//        SUPERUSER_DATABASE_URL (seed/teardown; bypasses RLS)

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

const WS = randomUUID();
const EMAIL = `last-owner-${process.pid}@test.local`;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

function mintToken(user) {
  return jwt.sign(
    { userId: user.id, email: user.email, displayName: user.email, isEmailVerified: true, isActive: true, sessionId: user.id },
    PRIVATE_KEY,
    { algorithm: 'RS256', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
}

async function http(method, path, token) {
  const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': WS };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, { method, headers });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior leftovers.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [EMAIL]);

  // Seed: one user + one principal + one workspace + one owner membership.
  const user = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Last Owner','x') RETURNING id`,
    [EMAIL]
  )).rows[0];
  user.email = EMAIL;
  const principalId = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Last Owner')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name
     RETURNING id`,
    [user.id]
  )).rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'last-owner-test',$2)`,
    [WS, user.id]
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'owner')`,
    [WS, principalId]
  );

  // Baseline: confirm the owner is on the workspace before we try to remove them.
  const ownerCountBefore = await su.query(
    `SELECT count(*)::int n FROM workspace.workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
    [WS]
  );
  check('seed: workspace has exactly 1 owner pre-DELETE', ownerCountBefore.rows[0].n === 1);

  const token = mintToken(user);

  // The HTTP shape: the lone owner attempts to remove themselves. requireRole(admin)
  // PASSES (owner >= admin); the controller calls removeMember which throws
  // LastOwnerRemovalError; the controller catches it and emits 409 + problem+json.
  const res = await http('DELETE', `/v1/workspaces/${WS}/members/${principalId}`, token);
  check(
    `DELETE last-owner /v1/workspaces/:id/members/:principalId → 409 (got ${res.status})`,
    res.status === 409,
    res.status === 200 ? 'REGRESSION: lone owner was allowed to remove themselves' : ''
  );
  // problem+json shape sanity (RFC 7807).
  check(
    'DELETE response carries a problem+json body identifying the last-owner floor',
    typeof res.body === 'object' && res.body !== null &&
      (res.body.title === 'Last Owner Floor' || (typeof res.body.detail === 'string' && /last owner/i.test(res.body.detail)))
  );

  // The hard guarantee — the owner is STILL on the workspace after the failed DELETE.
  const ownerCountAfter = await su.query(
    `SELECT count(*)::int n FROM workspace.workspace_members WHERE workspace_id = $1 AND role = 'owner'`,
    [WS]
  );
  check('post-DELETE: workspace STILL has 1 owner (membership row intact)', ownerCountAfter.rows[0].n === 1);

  // Teardown.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [user.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ last-owner HTTP floor FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ last-owner HTTP floor holds: DELETE on the lone owner → 409, owner still on workspace');
}

main().catch((e) => {
  console.error('last-owner-http-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
