#!/usr/bin/env tsx
// next-UX P5 — workspace.ensure_solo_org_for_caller (mig 213): the SECURITY DEFINER wrapper the
// create-workspace path calls. Drives it under the REAL D50 app role (agentworkspace_app) to prove the
// grant + SECDEF bypass work, and that the owner-check refuses a non-owner. Seeds via the superuser.
//
// Env: SUPERUSER_DATABASE_URL + ORG_TEST_APP_URL (app role).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:solo-org-for-caller

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APP = process.env.ORG_TEST_APP_URL || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const su = new pg.Client({ connectionString: SUPER });
const app = new pg.Client({ connectionString: APP });
const wsIds: string[] = [];
const orgIds: string[] = [];
const userIds: string[] = [];

async function seedUser(): Promise<string> {
  const email = `soloorg-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'U') RETURNING id`, [email]);
  const userId = u.rows[0].id as string;
  await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'U')`, [userId]);
  userIds.push(userId);
  return userId;
}
async function seedWorkspace(ownerUserId: string, kind = 'team'): Promise<string> {
  const w = await su.query(`INSERT INTO workspace.workspaces (name, owner_id, kind) VALUES ($1, $2, $3) RETURNING id`, [`WS ${kind}`, ownerUserId, kind]);
  wsIds.push(w.rows[0].id);
  return w.rows[0].id as string;
}
const callForCaller = async (wsId: string, callerUser: string): Promise<string | null> =>
  (await app.query(`SELECT workspace.ensure_solo_org_for_caller($1, $2) AS org_id`, [wsId, callerUser])).rows[0].org_id;

before(async () => { await su.connect(); await app.connect(); });
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);
  await app.end();
  await su.end();
});

test('the OWNER (via the app role) gets a solo org — SECDEF wrapper bypasses RLS, grant works', async () => {
  const owner = await seedUser();
  const wsId = await seedWorkspace(owner, 'team');
  const orgId = await callForCaller(wsId, owner);
  assert.ok(orgId, 'the app role got an org id (EXECUTE grant + SECDEF bypass both work)');
  orgIds.push(orgId!);
  assert.equal((await su.query(`SELECT org_id FROM workspace.workspaces WHERE id = $1`, [wsId])).rows[0].org_id, orgId, 'workspace linked');
});

test('a NON-owner gets NULL — the owner-check refuses, no org created, workspace stays unlinked', async () => {
  const owner = await seedUser();
  const stranger = await seedUser();
  const wsId = await seedWorkspace(owner, 'team');
  const before = (await su.query(`SELECT count(*)::int AS n FROM identity.organization`)).rows[0].n as number;
  const r = await callForCaller(wsId, stranger);
  const after2 = (await su.query(`SELECT count(*)::int AS n FROM identity.organization`)).rows[0].n as number;
  assert.equal(r, null, 'stranger → NULL');
  assert.equal(after2, before, 'no org created for a non-owner');
  assert.equal((await su.query(`SELECT org_id FROM workspace.workspaces WHERE id = $1`, [wsId])).rows[0].org_id, null, 'workspace stays unlinked');
});

test('idempotent — a second owner call returns the same org', async () => {
  const owner = await seedUser();
  const wsId = await seedWorkspace(owner, 'team');
  const first = await callForCaller(wsId, owner);
  orgIds.push(first!);
  assert.equal(await callForCaller(wsId, owner), first, 'same org id');
});

test('personal spaces are skipped — even the owner gets NULL (private homes aren’t org-grouped)', async () => {
  const owner = await seedUser();
  const wsId = await seedWorkspace(owner, 'personal');
  assert.equal(await callForCaller(wsId, owner), null, 'personal → no org');
});
