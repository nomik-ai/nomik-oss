#!/usr/bin/env tsx
// next-UX P1 (spaces, frame 06) — the cross-space members directory ISOLATION + PRIVACY test.
//
// This is the security proof for the SECURITY DEFINER `workspace.member_directory` fn (migration 206).
// The fn deliberately bypasses RLS (a normal scoped query can't aggregate across the caller's
// workspaces — the workspace_members policy hides peers when no workspace is bound, mig 143), so its
// scoping must be proven by data, not assumed. We seed a controlled multi-tenant graph and assert:
//   1. ISOLATION — the caller sees ONLY members of the team/org spaces they're in (never a stranger).
//   2. PRIVACY — hasPrivateSpace is a BOOLEAN; the personal-workspace id NEVER appears in the payload
//      (frame 06 anno 2, "a lock, not a link"). Asserted by scanning the full serialized result.
//   3. GRANT — the demoted app role (agentworkspace_app, post-D50) may EXECUTE the fn.
//
// The fn is SECURITY DEFINER, so its result is driven by the caller_principal ARGUMENT, not the DB
// role — calling via the superuser seed connection exercises the identical scoping code path.
//
// Env: SUPERUSER_DATABASE_URL (seed + call + teardown). Real PG required.
// Run: pnpm --filter @agentworkspace/workspaces-api run test:member-directory

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const HOST = process.env.PG_HOST || 'localhost';
const PG_PORT = process.env.PG_PORT || '15432';
const DB = process.env.PG_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PG_PORT}/${DB}`;

// Fixed fixture ids → deterministic teardown. `md` = member-directory test namespace.
const uid = () => crypto.randomUUID();
const U_A = uid(), U_B = uid(), U_C = uid();
const WT = uid(); // team space A + B share
const WX = uid(); // team space only C is in
const PA = uid(); // A's personal space
const PB = uid(); // B's personal space
const EMAILS = [`md-a-${U_A}@x.test`, `md-b-${U_B}@x.test`, `md-c-${U_C}@x.test`];

const su = new pg.Client({ connectionString: SUPER_URL });
let pA = '', pB = '', pC = '';

async function insertWorkspace(id: string, name: string, ownerUserId: string, kind: string) {
  // Bind app.current_workspace so the AFTER INSERT seed_oracle_quota trigger (SECURITY DEFINER,
  // FORCE-RLS insert policy) passes — same dance as members-api-test.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [id]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id, kind) VALUES ($1, $2, $3, $4)`,
    [id, name, ownerUserId, kind],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
}

before(async () => {
  await su.connect();
  // Clean any prior leftovers first.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WT, WX, PA, PB]]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [EMAILS]);

  const users: Record<string, string> = { [EMAILS[0]]: U_A, [EMAILS[1]]: U_B, [EMAILS[2]]: U_C };
  for (const [email, id] of Object.entries(users)) {
    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash, is_active) VALUES ($1, $2, $2, 'x', true)`,
      [id, email],
    );
  }
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)
       AND id NOT IN (SELECT user_id FROM identity.principals WHERE user_id IS NOT NULL)`,
    [[U_A, U_B, U_C]],
  );
  const pidOf = async (userId: string) =>
    (await su.query<{ id: string }>(`SELECT id FROM identity.principals WHERE user_id = $1`, [userId])).rows[0].id;
  pA = await pidOf(U_A); pB = await pidOf(U_B); pC = await pidOf(U_C);

  // Team space WT: A (owner) + B (member). Team space WX: C (owner) only.
  await insertWorkspace(WT, 'md-team-shared', U_A, 'team');
  await insertWorkspace(WX, 'md-team-other', U_C, 'team');
  // Personal homes: A and B each have one; C has none.
  await insertWorkspace(PA, 'Private', U_A, 'personal');
  await insertWorkspace(PB, 'Private', U_B, 'personal');

  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES
       ($1, $2, 'owner'), ($1, $3, 'member'),
       ($4, $5, 'owner'),
       ($6, $2, 'owner'),
       ($7, $3, 'owner')
     ON CONFLICT (workspace_id, principal_id) DO UPDATE SET role = EXCLUDED.role`,
    [WT, pA, pB, WX, pC, PA, PB],
  );
});

after(async () => {
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WT, WX, PA, PB]]);
  await su.query(`DELETE FROM identity.principals WHERE user_id = ANY($1)`, [[U_A, U_B, U_C]]);
  await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[U_A, U_B, U_C]]);
  await su.end();
});

const directory = async (caller: string) =>
  (await su.query(`SELECT * FROM workspace.member_directory($1) ORDER BY principal_id`, [caller])).rows;

test('ISOLATION — A sees only the members of shared team spaces (A + B), never the stranger C', async () => {
  const rows = await directory(pA);
  const ids = rows.map((r: any) => r.principal_id).sort();
  assert.deepEqual(ids, [pA, pB].sort(), 'directory must be exactly A and B');
  assert.equal(rows.find((r: any) => r.principal_id === pC), undefined, 'C shares no space with A — must be absent');
});

test('PRIVACY — hasPrivateSpace is a boolean and the personal-workspace id never leaks', async () => {
  const rows = await directory(pA);
  const a = rows.find((r: any) => r.principal_id === pA);
  const b = rows.find((r: any) => r.principal_id === pB);
  assert.equal(a.has_private_space, true, 'A owns a personal space');
  assert.equal(b.has_private_space, true, 'B owns a personal space');

  // The shared_spaces list is team/org only — the personal homes are excluded.
  const spaceIds = rows.flatMap((r: any) => (r.shared_spaces ?? []).map((s: any) => s.workspaceId));
  assert.ok(spaceIds.includes(WT), 'the shared team space appears');
  assert.ok(!spaceIds.includes(PA) && !spaceIds.includes(PB), 'NO personal space id in shared_spaces');

  // Belt-and-suspenders: scan the ENTIRE serialized payload — neither personal ws id may appear ANYWHERE.
  const blob = JSON.stringify(rows);
  assert.ok(!blob.includes(PA), 'A’s personal ws id must not leak');
  assert.ok(!blob.includes(PB), 'B’s personal ws id must not leak');
});

test('a member with NO personal space reports hasPrivateSpace=false', async () => {
  const rows = await directory(pC);
  const ids = rows.map((r: any) => r.principal_id);
  assert.deepEqual(ids, [pC], 'C shares only WX (with nobody else) — directory is just C');
  assert.equal(rows[0].has_private_space, false, 'C has no personal space');
  assert.deepEqual(rows[0].shared_spaces.map((s: any) => s.workspaceId), [WX]);
});

test('GRANT — the demoted app role (agentworkspace_app) may EXECUTE the fn', async () => {
  const r = await su.query<{ ok: boolean }>(
    `SELECT has_function_privilege('agentworkspace_app', 'workspace.member_directory(uuid)', 'EXECUTE') AS ok`,
  );
  assert.equal(r.rows[0].ok, true);
});
