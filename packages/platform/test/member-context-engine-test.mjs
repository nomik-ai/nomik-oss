#!/usr/bin/env node
// WS7 §2.6 (D44/D46/D47) — member-context engine acceptance test.
//
// HTTP-shaped against a live workspaces-api (port 3103) — proves the 4 new
// endpoints route through the gates correctly and enforce the structural
// floors:
//
//   1. POST .../context/starter        — D46 invited-member seed; appends v1.
//   2. GET  .../context (own)          — returns prefs + current model + history.
//   3. POST .../context/model          — Nomik writes a new version with `reason`;
//                                        getContext picks up the new pin.
//   4. POST .../context/nudge          — REFUSES when nudges_opt_in !== true (422),
//                                        ACCEPTED when the member opts in (202).
//   5. GET  .../context (other)        — owner-role required to read another
//                                        member's context (D47 governance floor).
//
// Boots ONLY workspaces-api with a known JWT keypair (same pattern as
// last-owner-http and vault-secret-quota); seeds workspace + owner + member
// via superuser pg; mints JWTs; drives the endpoints; asserts.

import pg from 'pg';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

const WORKSPACES = process.env.WORKSPACES_URL || 'http://localhost:3103';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://postgres:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;
const PRIVATE_KEY = process.env.JWT_PRIVATE_KEY;

if (!PRIVATE_KEY) {
  console.error('JWT_PRIVATE_KEY env required (same keypair workspaces-api was booted with)');
  process.exit(2);
}

const WS = randomUUID();
const OWNER_EMAIL = `wmc-owner-${process.pid}@test.local`;
const MEMBER_EMAIL = `wmc-member-${process.pid}@test.local`;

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

async function http(method, path, token, body) {
  const headers = { 'Content-Type': 'application/json', 'X-Workspace-Id': WS };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${WORKSPACES}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean prior leftovers.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email IN ($1, $2)`, [OWNER_EMAIL, MEMBER_EMAIL]);

  // Seed: 2 users (owner + member), 2 principals, 1 workspace, 2 memberships.
  const owner = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Owner','x') RETURNING id`,
    [OWNER_EMAIL]
  )).rows[0]; owner.email = OWNER_EMAIL;
  const memberUser = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Member','x') RETURNING id`,
    [MEMBER_EMAIL]
  )).rows[0]; memberUser.email = MEMBER_EMAIL;

  const ownerP = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Owner')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    [owner.id]
  )).rows[0].id;
  const memberP = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Member')
     ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
    [memberUser.id]
  )).rows[0].id;

  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'wmc-test',$2)`,
    [WS, owner.id]
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
     VALUES ($1, $2, 'owner', $3::jsonb), ($1, $4, 'member', $5::jsonb)`,
    [
      WS, ownerP,
      JSON.stringify({ detail_level: 'concise', altitude: 'org' }),
      memberP,
      // member starts WITHOUT nudge opt-in — used to assert the D44 floor.
      JSON.stringify({ detail_level: 'detailed', altitude: 'task', nudges_opt_in: false })
    ]
  );

  const ownerToken = mintToken(owner);
  const memberToken = mintToken(memberUser);

  // ── 1. POST starter — seeds v1 model-of-you for the new member ──────────
  console.log('── starter assembly (D46) ──────────────────────────────────────');
  const starter = await http('POST', `/v1/workspaces/${WS}/members/${memberP}/context/starter`, ownerToken);
  check(`starter → 200 (got ${starter.status})`, starter.status === 200);
  const starterModel = starter.body?.data?.model;
  check('starter response carries model.version=1', starterModel?.version === 1);
  check('starter row has author=oracle', starterModel?.author === 'oracle');
  check('starter row reason is non-empty (D47 glass-box)', typeof starterModel?.reason === 'string' && starterModel.reason.length > 0);

  // ── 2. GET own context (member reads themselves) ────────────────────────
  console.log('\n── get own context ──────────────────────────────────────────────');
  // own-context read uses the OWNER route shape (the route is owner-gated to
  // protect cross-member reads). For a SELF read we'd hit /me/context-prefs
  // (D45 endpoint, member-gated). Here we exercise the engine-level GET as
  // the owner reading their own — proves the shape + the is_own flag.
  const getOwn = await http('GET', `/v1/workspaces/${WS}/members/${ownerP}/context`, ownerToken);
  check(`GET own context → 200 (got ${getOwn.status})`, getOwn.status === 200);
  check('GET own returns is_own=true', getOwn.body?.data?.is_own === true);
  check('GET own returns context_prefs', getOwn.body?.data?.context_prefs && typeof getOwn.body.data.context_prefs === 'object');

  // ── 3. POST model — Nomik writes v2 with reason ────────────────────────
  console.log('\n── update_model (Nomik writes versioned row) ──────────────────');
  const update = await http('POST', `/v1/workspaces/${WS}/members/${memberP}/context/model`, ownerToken, {
    model: { summary: 'works async best in PT mornings', focus_areas: ['migrations'] },
    reason: 'Observed three PRs landing 8-10am PT over the last sprint.'
  });
  check(`update_model → 200 (got ${update.status})`, update.status === 200);
  check('update_model version=2 (after starter v1)', update.body?.data?.model?.version === 2);

  // missing reason → 422 (D47 glass-box invariant)
  const updateNoReason = await http('POST', `/v1/workspaces/${WS}/members/${memberP}/context/model`, ownerToken, {
    model: { summary: 'whatever' }
    // no reason
  });
  check(`update_model without reason → 422 (got ${updateNoReason.status}) — D47 glass-box`,
    updateNoReason.status === 422);

  // ── 4. POST nudge — REFUSED before opt-in, ACCEPTED after ───────────────
  console.log('\n── nudge (D44 opt-in floor) ────────────────────────────────────');
  const nudgeRefused = await http('POST', `/v1/workspaces/${WS}/members/${memberP}/context/nudge`, ownerToken, {
    reason: 'You have 2 PRs waiting on review'
  });
  check(`nudge BEFORE opt-in → 422 (got ${nudgeRefused.status}) — D44 floor`,
    nudgeRefused.status === 422);
  check('refusal body identifies nudges_opt_in field',
    JSON.stringify(nudgeRefused.body).includes('nudges_opt_in'));

  // Opt the member in (write directly to the row — D45 endpoint would also
  // work, but doing it via SQL keeps this test focused).
  await su.query(
    `UPDATE workspace.workspace_members
       SET context_prefs = $1::jsonb
     WHERE workspace_id = $2 AND principal_id = $3`,
    [JSON.stringify({ detail_level: 'detailed', altitude: 'task', nudges_opt_in: true }), WS, memberP]
  );

  const nudgeAccepted = await http('POST', `/v1/workspaces/${WS}/members/${memberP}/context/nudge`, ownerToken, {
    reason: 'You have 2 PRs waiting on review'
  });
  check(`nudge AFTER opt-in → 202 (got ${nudgeAccepted.status})`, nudgeAccepted.status === 202);
  check('nudge response acknowledges the principal', nudgeAccepted.body?.data?.principal_id === memberP);

  // ── 5. Read another member's context — owner allowed, member denied ─────
  console.log('\n── governance floor (read-other gating, §5) ────────────────────');
  // Owner reading the member's context — allowed.
  const ownerReadMember = await http('GET', `/v1/workspaces/${WS}/members/${memberP}/context`, ownerToken);
  check(`owner reads member's context → 200 (got ${ownerReadMember.status})`, ownerReadMember.status === 200);
  check('response carries is_own=false for cross-member read', ownerReadMember.body?.data?.is_own === false);

  // Member (non-owner) reading owner's context — must be denied at the route
  // gate (owner-role on the path).
  const memberReadOwner = await http('GET', `/v1/workspaces/${WS}/members/${ownerP}/context`, memberToken);
  check(`member reads owner's context → 403/404 (got ${memberReadOwner.status})`,
    memberReadOwner.status === 403 || memberReadOwner.status === 404);

  // ── Teardown ────────────────────────────────────────────────────────────
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE id IN ($1, $2)`, [owner.id, memberUser.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ member-context engine FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ member-context engine holds: starter + assemble + Nomik writes + D44 floor + §5 governance');
}

main().catch((e) => {
  console.error('member-context-engine-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
