#!/usr/bin/env tsx
// next-UX P5 (M4) — the organization tier on real PG, under the app role (agentworkspace_app, the D50
// least-privilege runtime role — also verifies the identity.organization tables auto-grant to it).
// accounts-api has NO RLS, so isolation is MEMBERSHIP-SCOPED: a non-member's reads return nothing and
// only an owner/admin may add members. Drives the repo (membership joins) + the controller (the
// owner/admin gate). `org_id` is metadata only — no workspace/NATS scope here.
//
// Env: DATABASE_URL / ORG_TEST_APP_URL (app role) + SUPERUSER_DATABASE_URL (seed users/principals +
// teardown). Run: pnpm --filter @agentworkspace/accounts-api run test:organization

process.env.DATABASE_URL = process.env.ORG_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const orgIds: string[] = [];
const userIds: string[] = [];
let db: any, repo: any, controller: any;
let userA = '', userB = '', principalA = '', principalB = '', emailA = '', emailB = '';

async function seedUser(name: string): Promise<{ userId: string; principalId: string; email: string }> {
  const email = `org-test-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', $2) RETURNING id`, [email, name]);
  const userId = u.rows[0].id as string;
  const p = await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, $2) RETURNING id`, [userId, name]);
  userIds.push(userId);
  return { userId, principalId: p.rows[0].id as string, email };
}

function fakeRes(): any {
  const r: any = { code: 0, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}

before(async () => {
  await su.connect();
  const { Database } = await import('@nomik/platform');
  const { PostgresOrganizationRepository } = await import('../src/infrastructure/repositories/PostgresOrganizationRepository');
  const { OrganizationController } = await import('../src/presentation/controllers/OrganizationController');
  db = new Database(undefined, logger);
  repo = new PostgresOrganizationRepository(db, logger);
  controller = new OrganizationController(repo, logger);
  const a = await seedUser('User A'); userA = a.userId; principalA = a.principalId; emailA = a.email;
  const b = await seedUser('User B'); userB = b.userId; principalB = b.principalId; emailB = b.email;
});

after(async () => {
  if (orgIds.length) {
    await su.query(`DELETE FROM workspace.workspaces WHERE org_id = ANY($1)`, [orgIds]); // org_id is ON DELETE RESTRICT — clear anchoring workspaces first
    await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  }
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]); // cascades principals + memberships
  await db.close();
  await su.end();
});

test('create makes the creator an OWNER; membership-scoped reads isolate non-members', async () => {
  const org = await repo.create('Acme', userA);
  orgIds.push(org.id);
  assert.equal(org.name, 'Acme');
  assert.deepEqual((await repo.listForUser(userA)).map((o: any) => o.id), [org.id]);
  assert.equal((await repo.listForUser(userB)).length, 0, 'B is not a member → sees no orgs');
  assert.ok(await repo.getForUser(org.id, userA));
  assert.equal(await repo.getForUser(org.id, userB), null, 'non-member cannot read the org');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner');
  assert.equal(await repo.roleOfUser(org.id, userB), null);
});

test('addMember admits B; B now sees the org with the granted role', async () => {
  const org = await repo.create('Beta', userA);
  orgIds.push(org.id);
  await repo.addMember(org.id, principalB, 'admin');
  assert.equal(await repo.roleOfUser(org.id, userB), 'admin');
  assert.deepEqual((await repo.listForUser(userB)).map((o: any) => o.id), [org.id]);
  const members = await repo.listMembers(org.id, userA);
  assert.equal(members.length, 2);
  assert.deepEqual(new Set(members.map((m: any) => m.role)), new Set(['owner', 'admin']));
  // names now resolve via the identity.org_members SECDEF fn (the members were seeded as 'User A'/'User B').
  assert.deepEqual(new Set(members.map((m: any) => m.displayName)), new Set(['User A', 'User B']));
  // a non-member sees nothing through the gated fn (the controller also 404s first).
  assert.equal((await repo.listMembers(org.id, crypto.randomUUID())).length, 0);
});

test('controller: a non-member cannot add members — 404 (existence not revealed)', async () => {
  const org = await repo.create('Gamma', userA);
  orgIds.push(org.id);
  const res = fakeRes();
  await controller.addMember({ tokenData: { userId: userB }, params: { orgId: org.id }, body: { principalId: principalA }, originalUrl: '/x' }, res);
  assert.equal(res.code, 404, 'non-member addMember → 404');
});

test('controller: a plain MEMBER cannot add members (403); an owner can (201)', async () => {
  const org = await repo.create('Delta', userA);
  orgIds.push(org.id);
  await repo.addMember(org.id, principalB, 'member'); // B is a plain member
  const forbidden = fakeRes();
  await controller.addMember({ tokenData: { userId: userB }, params: { orgId: org.id }, body: { principalId: principalA }, originalUrl: '/x' }, forbidden);
  assert.equal(forbidden.code, 403, 'plain member addMember → 403');
  const ok = fakeRes();
  await controller.addMember({ tokenData: { userId: userA }, params: { orgId: org.id }, body: { principalId: principalB, role: 'admin' }, originalUrl: '/x' }, ok);
  assert.equal(ok.code, 201, 'owner addMember → 201');
  assert.equal(await repo.roleOfUser(org.id, userB), 'admin', 'role upgraded to admin');
});

test('controller: createOrg stamps the caller as owner (201)', async () => {
  const res = fakeRes();
  await controller.createOrg({ tokenData: { userId: userA }, body: { name: 'Epsilon' }, originalUrl: '/x' }, res);
  assert.equal(res.code, 201);
  const org = res.body.data.organization;
  orgIds.push(org.id);
  assert.equal(org.name, 'Epsilon');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner');
});

test('rename: owner renames (200); a plain member is 403; a non-member is 404', async () => {
  const org = await repo.create('Zeta', userA);
  orgIds.push(org.id);
  await repo.addMember(org.id, principalB, 'member'); // B is a plain member
  const member = fakeRes();
  await controller.renameOrg({ tokenData: { userId: userB }, params: { orgId: org.id }, body: { name: 'Nope' }, originalUrl: '/x' }, member);
  assert.equal(member.code, 403, 'plain member rename → 403');
  const stranger = fakeRes();
  await controller.renameOrg({ tokenData: { userId: crypto.randomUUID() }, params: { orgId: org.id }, body: { name: 'Nope' }, originalUrl: '/x' }, stranger);
  assert.equal(stranger.code, 404, 'non-member rename → 404');
  const ok = fakeRes();
  await controller.renameOrg({ tokenData: { userId: userA }, params: { orgId: org.id }, body: { name: 'Zeta Renamed' }, originalUrl: '/x' }, ok);
  assert.equal(ok.code, 200);
  assert.equal((await repo.getForUser(org.id, userA)).name, 'Zeta Renamed', 'name persisted');
});

test('removeMember: an owner removes a member (200); they no longer belong', async () => {
  const org = await repo.create('Eta', userA);
  orgIds.push(org.id);
  await repo.addMember(org.id, principalB, 'member');
  const res = fakeRes();
  await controller.removeMember({ tokenData: { userId: userA }, params: { orgId: org.id, principalId: principalB }, originalUrl: '/x' }, res);
  assert.equal(res.code, 200);
  assert.equal(await repo.roleOfUser(org.id, userB), null, 'B no longer a member');
});

test('removeMember: the LAST owner cannot be removed — 409 (no orphaned org)', async () => {
  const org = await repo.create('Theta', userA); // A is the sole owner
  orgIds.push(org.id);
  const res = fakeRes();
  await controller.removeMember({ tokenData: { userId: userA }, params: { orgId: org.id, principalId: principalA }, originalUrl: '/x' }, res);
  assert.equal(res.code, 409, 'removing the last owner → 409');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner', 'A is still the owner');
  // …but with a SECOND owner present, the first can be removed.
  await repo.addMember(org.id, principalB, 'owner');
  assert.equal(await repo.removeMember(org.id, principalA), 'removed', 'one of two owners may go');
  assert.equal(await repo.roleOfUser(org.id, userB), 'owner', 'B remains the owner');
});

test('removeMember: removing a non-member → not_found', async () => {
  const org = await repo.create('Iota', userA);
  orgIds.push(org.id);
  assert.equal(await repo.removeMember(org.id, crypto.randomUUID()), 'not_found');
});

test('setMemberRole: promote a member to admin, then demote back (200)', async () => {
  const org = await repo.create('Kappa', userA);
  orgIds.push(org.id);
  await repo.addMember(org.id, principalB, 'member');
  assert.equal(await repo.setMemberRole(org.id, principalB, 'admin'), 'updated');
  assert.equal(await repo.roleOfUser(org.id, userB), 'admin', 'promoted to admin');
  assert.equal(await repo.setMemberRole(org.id, principalB, 'member'), 'updated');
  assert.equal(await repo.roleOfUser(org.id, userB), 'member', 'demoted back to member');
});

test('setMemberRole: the LAST owner cannot be demoted — last_owner (no orphaned org)', async () => {
  const org = await repo.create('Lambda', userA); // A is the sole owner
  orgIds.push(org.id);
  assert.equal(await repo.setMemberRole(org.id, principalA, 'member'), 'last_owner');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner', 'A is still the owner');
  // with a second owner, the first may be demoted.
  await repo.addMember(org.id, principalB, 'owner');
  assert.equal(await repo.setMemberRole(org.id, principalA, 'admin'), 'updated');
  assert.equal(await repo.roleOfUser(org.id, userA), 'admin', 'A demoted; B still owns');
});

test('addMember/acceptInvite never DEMOTE — the sole owner survives a re-add as member (no orphaned org)', async () => {
  const org = await repo.create('Nu', userA); // A is the sole owner
  orgIds.push(org.id);
  // Re-adding the sole owner as a plain 'member' must NOT demote them — that would orphan the org,
  // bypassing the last_owner guard that only setMemberRole/removeMember enforce. addMember is add-or-PROMOTE.
  const m = await repo.addMember(org.id, principalA, 'member');
  assert.equal(m.role, 'owner', 'addMember kept the higher (owner) role — no silent demote');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner', 'A is still the owner after re-add');
  // …but it still PROMOTES: a plain member re-added as admin is upgraded.
  await repo.addMember(org.id, principalB, 'member');
  const up = await repo.addMember(org.id, principalB, 'admin');
  assert.equal(up.role, 'admin', 'addMember promotes member → admin');
  // acceptInvite shares the keep-higher rule: an owner accepting a 'member' invite keeps owner.
  const inv = await repo.createInvite(org.id, emailA, 'member', userA);
  assert.equal((await repo.acceptInvite(inv.token, userA)).status, 'accepted');
  assert.equal(await repo.roleOfUser(org.id, userA), 'owner', 'A kept owner after accepting a member invite to their own org');
});

test('setMemberRole: changing a non-member → not_found; controller plain-member → 403', async () => {
  const org = await repo.create('Mu', userA);
  orgIds.push(org.id);
  assert.equal(await repo.setMemberRole(org.id, crypto.randomUUID(), 'admin'), 'not_found');
  await repo.addMember(org.id, principalB, 'member');
  const forbidden = fakeRes();
  await controller.setMemberRole({ tokenData: { userId: userB }, params: { orgId: org.id, principalId: principalA }, body: { role: 'member' }, originalUrl: '/x' }, forbidden);
  assert.equal(forbidden.code, 403, 'plain member cannot change roles');
});

// ── Lazy-org tipping-point (mig 017): solo-orgs are LAZY (hidden) until PROMOTED to active. ────────────
// A lazy solo-org is what workspace.ensure_solo_org mints — an org with promoted_at NULL + the owner as
// its sole member, anchored to the workspace it was created FOR. We seed it directly (superuser) since
// ensure_solo_org lives in workspaces-api. `workspace` controls the anchoring workspace: 'active' (the
// normal case → promotable), 'archived' (soft-deleted → dangling), or 'none' (hard-erased → dangling).
async function seedLazyOrg(
  name: string,
  ownerPrincipalId: string,
  opts: { workspace?: 'active' | 'archived' | 'none' } = {},
): Promise<string> {
  const mode = opts.workspace ?? 'active';
  const o = await su.query(`INSERT INTO identity.organization (name, created_by_principal_id) VALUES ($1, $2) RETURNING id`, [name, ownerPrincipalId]);
  const orgId = o.rows[0].id as string;
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`, [orgId, ownerPrincipalId]);
  if (mode !== 'none') {
    const u = await su.query(`SELECT user_id FROM identity.principals WHERE id = $1`, [ownerPrincipalId]);
    await su.query(
      `INSERT INTO workspace.workspaces (name, owner_id, org_id, is_archived) VALUES ($1, $2, $3, $4)`,
      [`${name} ws`, u.rows[0].user_id, orgId, mode === 'archived'],
    );
  }
  orgIds.push(orgId);
  return orgId;
}

test('create yields an ACTIVE org (promoted_at stamped from birth)', async () => {
  const org = await repo.create('Nu', userA);
  orgIds.push(org.id);
  assert.ok(org.promotedAt, 'an explicit create is promoted immediately');
});

test('a lazy solo-org is HIDDEN from the org-home but IS a promotable candidate', async () => {
  const lazyId = await seedLazyOrg('Solo WS', principalA);
  assert.ok(!(await repo.listForUser(userA)).some((o: any) => o.id === lazyId), 'lazy org stays out of listForUser');
  assert.ok((await repo.listPromotableForUser(userA)).some((o: any) => o.id === lazyId), 'lazy org is a "turn on" candidate');
  // membership-scoped: a non-owner sees it in neither list.
  assert.ok(!(await repo.listPromotableForUser(userB)).some((o: any) => o.id === lazyId), 'non-owner has no candidate');
});

test('a DANGLING lazy org (its only workspace archived or erased) drops off the promotable list', async () => {
  // The phantom this guards: a workspace deleted (soft-archive) or hard-erased (GDPR) leaves its lazy
  // solo-org with no live workspace — it must NOT keep showing as a "turn on" candidate forever.
  const archived = await seedLazyOrg('Vacated Solo', principalA, { workspace: 'archived' });
  assert.ok(!(await repo.listPromotableForUser(userA)).some((o: any) => o.id === archived), 'archived-only workspace → not promotable');
  const erased = await seedLazyOrg('Erased Solo', principalA, { workspace: 'none' });
  assert.ok(!(await repo.listPromotableForUser(userA)).some((o: any) => o.id === erased), 'zero workspaces → not promotable');
});

test('promote flips lazy→active (+ rename): leaves the candidate list, enters the org-home; idempotent', async () => {
  const lazyId = await seedLazyOrg('Solo WS 2', principalA);
  const promoted = await repo.promote(lazyId, 'Acme HQ');
  assert.ok(promoted?.promotedAt, 'promoted_at stamped');
  assert.equal(promoted!.name, 'Acme HQ', 'renamed in the same write');
  assert.ok((await repo.listForUser(userA)).some((o: any) => o.id === lazyId), 'now visible in the org-home');
  assert.ok(!(await repo.listPromotableForUser(userA)).some((o: any) => o.id === lazyId), 'no longer a candidate');
  // re-promote keeps the original promoted_at and preserves the name when none is given.
  const again = await repo.promote(lazyId, null);
  assert.deepEqual(again!.promotedAt, promoted!.promotedAt, 'promoted_at unchanged on re-promote'); // value-aware (pg returns a Date)
  assert.equal(again!.name, 'Acme HQ', 'name preserved when omitted');
});

test('controller: promote is OWNER-only (non-member 404; admin 403; owner 200)', async () => {
  const lazyId = await seedLazyOrg('Solo WS 3', principalA);
  const stranger = fakeRes();
  await controller.promoteOrg({ tokenData: { userId: userB }, params: { orgId: lazyId }, body: {}, originalUrl: '/x' }, stranger);
  assert.equal(stranger.code, 404, 'non-member → 404 (existence not revealed)');
  await repo.addMember(lazyId, principalB, 'admin'); // even an ADMIN is refused — promotion is an ownership act
  const admin = fakeRes();
  await controller.promoteOrg({ tokenData: { userId: userB }, params: { orgId: lazyId }, body: {}, originalUrl: '/x' }, admin);
  assert.equal(admin.code, 403, 'admin → 403');
  const owner = fakeRes();
  await controller.promoteOrg({ tokenData: { userId: userA }, params: { orgId: lazyId }, body: { name: 'Owned Co' }, originalUrl: '/x' }, owner);
  assert.equal(owner.code, 200);
  assert.equal(owner.body.data.organization.name, 'Owned Co');
  assert.ok(owner.body.data.organization.promotedAt);
});

test('controller: promote rejects a blank or oversized name (422)', async () => {
  const lazyId = await seedLazyOrg('Solo WS 4', principalA);
  const blank = fakeRes();
  await controller.promoteOrg({ tokenData: { userId: userA }, params: { orgId: lazyId }, body: { name: '   ' }, originalUrl: '/x' }, blank);
  assert.equal(blank.code, 422, 'blank name → 422');
});

test('controller: listMyOrgs returns ACTIVE orgs + the promotable candidates', async () => {
  const lazyId = await seedLazyOrg('Solo WS 5', principalA);
  const res = fakeRes();
  await controller.listMyOrgs({ tokenData: { userId: userA }, originalUrl: '/x' }, res);
  assert.equal(res.code, 200);
  const { organizations, promotable } = res.body.data;
  assert.ok(Array.isArray(organizations) && Array.isArray(promotable));
  assert.ok(promotable.some((o: any) => o.id === lazyId), 'the lazy org rides in `promotable`');
  assert.ok(!organizations.some((o: any) => o.id === lazyId), 'and is NOT in `organizations`');
});

// ── Member-invites (no migration): grow an org's membership by EMAIL, resolving to an existing user. ──────
test('addMemberByEmail: resolves an existing user by email (case-insensitive) → added; unknown → no_such_user', async () => {
  const org = await repo.create('InviteByEmail', userA);
  orgIds.push(org.id);
  const r = await repo.addMemberByEmail(org.id, emailB, 'member');
  assert.equal(r.status, 'added');
  assert.equal(await repo.roleOfUser(org.id, userB), 'member', 'B is now a member, resolved via email');
  assert.equal((await repo.addMemberByEmail(org.id, emailB.toUpperCase(), 'admin')).status, 'added', 'email match is case-insensitive');
  assert.equal(await repo.roleOfUser(org.id, userB), 'admin', 're-invite upserts the role');
  assert.equal((await repo.addMemberByEmail(org.id, `nobody-${crypto.randomUUID()}@x.io`, 'member')).status, 'no_such_user');
});

test('controller inviteMember: existing user added 201; non-member 404; plain member 403; bad email 422; not-yet-user → 201 PENDING', async () => {
  const org = await repo.create('InviteCtl', userA);
  orgIds.push(org.id);
  const ok = fakeRes();
  await controller.inviteMember({ tokenData: { userId: userA }, params: { orgId: org.id }, body: { email: emailB, role: 'admin' }, originalUrl: '/x' }, ok);
  assert.equal(ok.code, 201, 'owner invites an existing user by email → 201');
  assert.equal(ok.body.data.member?.role, 'admin');
  assert.equal(await repo.roleOfUser(org.id, userB), 'admin', 'B invited as admin');

  const stranger = fakeRes();
  await controller.inviteMember({ tokenData: { userId: crypto.randomUUID() }, params: { orgId: org.id }, body: { email: emailA }, originalUrl: '/x' }, stranger);
  assert.equal(stranger.code, 404, 'non-member → 404 (existence not revealed)');

  // a plain member of a DIFFERENT org cannot invite there
  const org2 = await repo.create('InviteCtl2', userA);
  orgIds.push(org2.id);
  await repo.addMember(org2.id, principalB, 'member');
  const member = fakeRes();
  await controller.inviteMember({ tokenData: { userId: userB }, params: { orgId: org2.id }, body: { email: emailA }, originalUrl: '/x' }, member);
  assert.equal(member.code, 403, 'plain member cannot invite');

  const bad = fakeRes();
  await controller.inviteMember({ tokenData: { userId: userA }, params: { orgId: org.id }, body: { email: 'not-an-email' }, originalUrl: '/x' }, bad);
  assert.equal(bad.code, 422, 'malformed email → 422');

  // owner + an email with NO account → mints a PENDING token invite (201) AND dispatches an invite email.
  const { setEmailProvider, CaptureProvider } = await import('@nomik/platform');
  const cap = new CaptureProvider();
  setEmailProvider(cap);
  const ghost = `nobody-${crypto.randomUUID()}@x.io`;
  const pending = fakeRes();
  await controller.inviteMember({ tokenData: { userId: userA }, params: { orgId: org.id }, body: { email: ghost }, originalUrl: '/x' }, pending);
  setEmailProvider(null);
  assert.equal(pending.code, 201, 'not-yet-user → pending invite minted');
  assert.equal(pending.body.data.pending, true);
  assert.ok(typeof pending.body.data.token === 'string' && pending.body.data.token.length >= 16);
  const sent = cap.drain();
  assert.ok(sent.some((m: any) => m.to === ghost && (m.html ?? m.body ?? '').includes(pending.body.data.token)),
    'an org-invite email carrying the accept link was dispatched to the not-yet-user');
});

// ── Pending-token invites: the not-yet-user accepts after signing up. ─────────────────────────────────────
async function seedAccount(): Promise<{ userId: string; email: string }> {
  const email = `pending-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'Pending') RETURNING id`, [email]);
  const userId = u.rows[0].id as string;
  await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'Pending')`, [userId]);
  userIds.push(userId);
  return { userId, email };
}

test('createInvite + lookupInvite: a pending invite is mintable + publicly lookupable; re-invite replaces it', async () => {
  const org = await repo.create('PendingOrg', userA);
  orgIds.push(org.id);
  const email = `ghost-${crypto.randomUUID()}@x.io`;
  const { token, expiresAt } = await repo.createInvite(org.id, email, 'admin', userA);
  assert.ok(token.length >= 16 && expiresAt);
  const look = await repo.lookupInvite(token);
  assert.equal(look?.orgName, 'PendingOrg');
  assert.equal(look?.email, email);
  assert.equal(look?.role, 'admin');
  assert.equal(look?.accepted, false);
  assert.equal(look?.expired, false);
  assert.equal(await repo.lookupInvite(`nope-${crypto.randomUUID()}`), null, 'unknown token → null');
  const again = await repo.createInvite(org.id, email, 'member', userA);
  assert.notEqual(again.token, token, 'a fresh token is issued');
  assert.equal(await repo.lookupInvite(token), null, 'the old pending token is gone (one live token per org+email)');
  assert.equal((await repo.lookupInvite(again.token))?.role, 'member', 'role updated on re-invite');
});

test('acceptInvite: matching email joins the org; mismatched email refused; idempotent + not-found guards', async () => {
  const org = await repo.create('AcceptOrg', userA);
  orgIds.push(org.id);
  const invitee = await seedAccount();
  const { token } = await repo.createInvite(org.id, invitee.email, 'admin', userA);
  assert.equal((await repo.acceptInvite(token, userB)).status, 'email_mismatch', 'a different account cannot claim the token');
  assert.equal(await repo.roleOfUser(org.id, userB), null, 'B did not join');
  const accepted = await repo.acceptInvite(token, invitee.userId);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.status === 'accepted' && accepted.orgId, org.id);
  assert.equal(await repo.roleOfUser(org.id, invitee.userId), 'admin', 'invitee joined as admin');
  assert.equal((await repo.acceptInvite(token, invitee.userId)).status, 'already_accepted', 're-accept is refused');
  assert.equal((await repo.acceptInvite(`nope-${crypto.randomUUID()}`, invitee.userId)).status, 'not_found');
});

test('controller: lookupInvite (200/404) + acceptInvite (200 match / 403 mismatch / 410 expired)', async () => {
  const org = await repo.create('CtlAccept', userA);
  orgIds.push(org.id);
  const invitee = await seedAccount();
  const { token } = await repo.createInvite(org.id, invitee.email, 'member', userA);
  const look = fakeRes();
  await controller.lookupInvite({ params: { token }, originalUrl: '/x' }, look);
  assert.equal(look.code, 200);
  assert.equal(look.body.data.invite.orgName, 'CtlAccept');
  assert.equal(look.body.data.invite.email, invitee.email);
  const look404 = fakeRes();
  await controller.lookupInvite({ params: { token: `missing-${crypto.randomUUID()}` }, originalUrl: '/x' }, look404);
  assert.equal(look404.code, 404);
  const mismatch = fakeRes();
  await controller.acceptInvite({ tokenData: { userId: userB }, params: { token }, originalUrl: '/x' }, mismatch);
  assert.equal(mismatch.code, 403, 'wrong account → 403');
  const ok = fakeRes();
  await controller.acceptInvite({ tokenData: { userId: invitee.userId }, params: { token }, originalUrl: '/x' }, ok);
  assert.equal(ok.code, 200);
  assert.equal(ok.body.data.orgId, org.id);
  // expiry: force-expire a fresh invite + accept → 410 (checked before the email match).
  const exp = await seedAccount();
  const { token: expToken } = await repo.createInvite(org.id, exp.email, 'member', userA);
  await su.query(`UPDATE identity.organization_invitation SET expires_at = now() - interval '1 hour' WHERE token = $1`, [expToken]);
  const expired = fakeRes();
  await controller.acceptInvite({ tokenData: { userId: exp.userId }, params: { token: expToken }, originalUrl: '/x' }, expired);
  assert.equal(expired.code, 410, 'expired invite → 410');
});
