#!/usr/bin/env tsx
// next-UX P5 — workspace.attach_workspace_to_org on real PG (mig 216): the org tipping-point WRITE.
// The fn is SECURITY DEFINER with PARAM-based gates (p_caller_user), so a superuser test that varies the
// caller exercises the double-gate directly: the caller must (1) be an OWNER/ADMIN of the target org AND
// (2) OWN the workspace; personal homes are never grouped. A failing gate returns NULL and changes
// nothing (no leak). This is the security-critical seam — definer rights crossing the FORCE-RLS fence —
// so every refusal path is locked, not just the happy path.
//
// Env: SUPERUSER_DATABASE_URL. Run: pnpm --filter @agentworkspace/workspaces-api run test:attach-workspace

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const su = new pg.Client({ connectionString: SUPER });
const wsIds: string[] = [];
const orgIds: string[] = [];
const userIds: string[] = [];

async function seedWorkspace(kind: string): Promise<{ wsId: string; userId: string; principalId: string }> {
  const email = `attach-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'Owner') RETURNING id`, [email]);
  const userId = u.rows[0].id as string;
  const p = await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Owner') RETURNING id`, [userId]);
  const principalId = p.rows[0].id as string;
  const w = await su.query(`INSERT INTO workspace.workspaces (name, owner_id, kind) VALUES ($1, $2, $3) RETURNING id`, [`WS ${kind}`, userId, kind]);
  const wsId = w.rows[0].id as string;
  userIds.push(userId); wsIds.push(wsId);
  return { wsId, userId, principalId };
}

async function seedOrg(ownerPrincipalId: string): Promise<string> {
  const o = await su.query(`INSERT INTO identity.organization (name, created_by_principal_id) VALUES ('Acme', $1) RETURNING id`, [ownerPrincipalId]);
  const orgId = o.rows[0].id as string;
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`, [orgId, ownerPrincipalId]);
  orgIds.push(orgId);
  return orgId;
}

const attach = async (wsId: string, orgId: string, callerUserId: string): Promise<string | null> =>
  (await su.query(`SELECT workspace.attach_workspace_to_org($1, $2, $3) AS org_id`, [wsId, orgId, callerUserId])).rows[0].org_id;
const orgIdOf = async (wsId: string): Promise<string | null> =>
  (await su.query(`SELECT org_id FROM workspace.workspaces WHERE id = $1`, [wsId])).rows[0].org_id;
const detach = async (wsId: string, orgId: string, callerUserId: string): Promise<boolean> =>
  (await su.query(`SELECT workspace.detach_workspace_from_org($1, $2, $3) AS ok`, [wsId, orgId, callerUserId])).rows[0].ok;
const deleteOrg = async (orgId: string, callerUserId: string): Promise<boolean> =>
  (await su.query(`SELECT workspace.delete_org($1, $2) AS ok`, [orgId, callerUserId])).rows[0].ok;
const orgExists = async (orgId: string): Promise<boolean> =>
  (await su.query(`SELECT 1 FROM identity.organization WHERE id = $1`, [orgId])).rows.length > 0;

before(async () => { await su.connect(); });
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);  // drop org_id refs first (RESTRICT)
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);          // cascades principals + members
  await su.end();
});

test('owner attaches their OWN workspace to an org they own → org_id is set', async () => {
  const owner = await seedWorkspace('team');
  const orgId = await seedOrg(owner.principalId);
  assert.equal(await attach(owner.wsId, orgId, owner.userId), orgId, 'returns the org id');
  assert.equal(await orgIdOf(owner.wsId), orgId, 'workspace.org_id now points at the org');
});

test('GATE 2 — attaching a workspace the caller does NOT own → NULL, nothing changes', async () => {
  const orgOwner = await seedWorkspace('team');
  const orgId = await seedOrg(orgOwner.principalId);
  const stranger = await seedWorkspace('team');         // owned by a different user
  assert.equal(await attach(stranger.wsId, orgId, orgOwner.userId), null, 'not your workspace → refused');
  assert.equal(await orgIdOf(stranger.wsId), null, 'the workspace was not moved');
});

test('GATE 1 — a plain MEMBER (not owner/admin) cannot pull their workspace in → NULL', async () => {
  const orgOwner = await seedWorkspace('team');
  const orgId = await seedOrg(orgOwner.principalId);
  const member = await seedWorkspace('team');
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'member')`, [orgId, member.principalId]);
  assert.equal(await attach(member.wsId, orgId, member.userId), null, 'plain member → refused');
  assert.equal(await orgIdOf(member.wsId), null, 'the workspace was not moved');
});

test('GATE 1 — a non-member cannot attach to an org at all → NULL', async () => {
  const orgOwner = await seedWorkspace('team');
  const orgId = await seedOrg(orgOwner.principalId);
  const outsider = await seedWorkspace('team');         // owns a workspace, but is no member of the org
  assert.equal(await attach(outsider.wsId, orgId, outsider.userId), null, 'non-member → refused');
  assert.equal(await orgIdOf(outsider.wsId), null, 'the workspace was not moved');
});

test('an ADMIN may attach their own workspace (owner/admin gate, not owner-only)', async () => {
  const orgOwner = await seedWorkspace('team');
  const orgId = await seedOrg(orgOwner.principalId);
  const admin = await seedWorkspace('team');
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'admin')`, [orgId, admin.principalId]);
  assert.equal(await attach(admin.wsId, orgId, admin.userId), orgId, 'admin is allowed');
  assert.equal(await orgIdOf(admin.wsId), orgId, 'admin’s workspace moved');
});

test('a PERSONAL home is never org-grouped → NULL, org_id stays null', async () => {
  const owner = await seedWorkspace('personal');
  const orgId = await seedOrg(owner.principalId);
  assert.equal(await attach(owner.wsId, orgId, owner.userId), null, 'personal → refused');
  assert.equal(await orgIdOf(owner.wsId), null, 'personal workspace.org_id stays null');
});

test('DETACH: the owner pulls their workspace back out → org_id NULL', async () => {
  const owner = await seedWorkspace('team');
  const orgId = await seedOrg(owner.principalId);
  await attach(owner.wsId, orgId, owner.userId);
  assert.equal(await detach(owner.wsId, orgId, owner.userId), true, 'detached');
  assert.equal(await orgIdOf(owner.wsId), null, 'workspace is ungrouped again');
});

test('DETACH refusals: not-your-workspace, and not-in-THIS-org → false, no change', async () => {
  const owner = await seedWorkspace('team');
  const orgId = await seedOrg(owner.principalId);
  await attach(owner.wsId, orgId, owner.userId);
  const stranger = await seedWorkspace('team');
  assert.equal(await detach(owner.wsId, orgId, stranger.userId), false, 'a non-owner of the workspace cannot detach it');
  assert.equal(await orgIdOf(owner.wsId), orgId, 'still attached');
  // a different org the caller owns, but the workspace isn't in it → false.
  const otherOrg = await seedOrg(owner.principalId);
  assert.equal(await detach(owner.wsId, otherOrg, owner.userId), false, 'wrong org → nothing to detach');
  assert.equal(await orgIdOf(owner.wsId), orgId, 'still in its real org');
});

test('DELETE org: the OWNER deletes → org gone, members cascade, workspaces ungrouped', async () => {
  const owner = await seedWorkspace('team');
  const orgId = await seedOrg(owner.principalId);
  await attach(owner.wsId, orgId, owner.userId);
  assert.equal(await deleteOrg(orgId, owner.userId), true, 'owner may delete');
  assert.equal(await orgExists(orgId), false, 'org is gone');
  assert.equal(await orgIdOf(owner.wsId), null, 'its workspace is ungrouped (the RESTRICT ref was cleared first)');
});

test('DELETE org: a plain ADMIN cannot delete (owner-only) → false, org survives', async () => {
  const owner = await seedWorkspace('team');
  const orgId = await seedOrg(owner.principalId);
  const admin = await seedWorkspace('team');
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'admin')`, [orgId, admin.principalId]);
  assert.equal(await deleteOrg(orgId, admin.userId), false, 'admin is not an owner → refused');
  assert.equal(await orgExists(orgId), true, 'org survives');
});

// ── Lazy-org lifecycle close (mig 222): attaching a workspace away from its solo-org tidies the vacated
// org iff it's now empty AND never promoted. ────────────────────────────────────────────────────────────
const ensureSoloOrg = async (wsId: string): Promise<string> => {
  const id = (await su.query(`SELECT workspace.ensure_solo_org($1) AS id`, [wsId])).rows[0].id as string;
  if (id) orgIds.push(id);
  return id;
};

test('CLEANUP: attaching a workspace away from its LAZY solo-org deletes the vacated org', async () => {
  const owner = await seedWorkspace('team');
  const solo = await ensureSoloOrg(owner.wsId);           // a lazy solo-org, owner.wsId linked to it
  assert.equal(await orgIdOf(owner.wsId), solo, 'workspace starts in its solo-org');
  const target = await seedOrg(owner.principalId);        // a different org the owner owns
  assert.equal(await attach(owner.wsId, target, owner.userId), target, 'moved to the target');
  assert.equal(await orgIdOf(owner.wsId), target, 'now in the target org');
  assert.equal(await orgExists(solo), false, 'the vacated lazy solo-org was tidied away');
});

test('CLEANUP: a vacated org that still has OTHER workspaces is NOT deleted', async () => {
  const owner = await seedWorkspace('team');
  const solo = await ensureSoloOrg(owner.wsId);
  const second = await seedWorkspace('team');             // share the solo-org (manually linked)
  await su.query(`UPDATE workspace.workspaces SET org_id = $1 WHERE id = $2`, [solo, second.wsId]);
  const target = await seedOrg(owner.principalId);
  await attach(owner.wsId, target, owner.userId);
  assert.equal(await orgExists(solo), true, 'source org still has the second workspace → kept');
  assert.equal(await orgIdOf(second.wsId), solo, 'the second workspace is untouched');
});

test('CLEANUP: a vacated PROMOTED (active) org is kept even when emptied', async () => {
  const owner = await seedWorkspace('team');
  const solo = await ensureSoloOrg(owner.wsId);
  await su.query(`UPDATE identity.organization SET promoted_at = now() WHERE id = $1`, [solo]); // promote it
  const target = await seedOrg(owner.principalId);
  await attach(owner.wsId, target, owner.userId);
  assert.equal(await orgExists(solo), true, 'a promoted org is the user’s to keep — never auto-deleted');
});
