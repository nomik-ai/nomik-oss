#!/usr/bin/env tsx
// next-UX P5 — workspace.ensure_solo_org + the workspaces.org_id FK on real PG (mig 212). Drives the
// idempotent solo-org backfill function: create a solo org named after the workspace, owned by the
// workspace owner's principal, and link org_id. Locks idempotency, the personal-space exclusion, and
// ON DELETE RESTRICT. Superuser-based (the function is called by the superuser in the migration; RLS
// scoping of the org API is covered by test:organization).
//
// Env: SUPERUSER_DATABASE_URL. Run: pnpm --filter @agentworkspace/workspaces-api run test:workspace-org-link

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
  const email = `wsorg-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'WS Owner') RETURNING id`, [email]);
  const userId = u.rows[0].id as string;
  const p = await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'WS Owner') RETURNING id`, [userId]);
  const principalId = p.rows[0].id as string;
  const w = await su.query(`INSERT INTO workspace.workspaces (name, owner_id, kind) VALUES ($1, $2, $3) RETURNING id`, [`WS ${kind}`, userId, kind]);
  const wsId = w.rows[0].id as string;
  userIds.push(userId); wsIds.push(wsId);
  return { wsId, userId, principalId };
}

before(async () => { await su.connect(); });
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);   // drop the org_id refs first (RESTRICT)
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);          // cascades principals + org_members
  await su.end();
});

test('ensure_solo_org creates a solo org named after the workspace, owned by its owner, and links it', async () => {
  const { wsId, principalId } = await seedWorkspace('team');
  const orgId = (await su.query(`SELECT workspace.ensure_solo_org($1) AS org_id`, [wsId])).rows[0].org_id as string;
  assert.ok(orgId, 'returns an org id');
  orgIds.push(orgId);
  assert.equal((await su.query(`SELECT org_id FROM workspace.workspaces WHERE id = $1`, [wsId])).rows[0].org_id, orgId, 'workspace.org_id set');
  const org = (await su.query(`SELECT name, created_by_principal_id FROM identity.organization WHERE id = $1`, [orgId])).rows[0];
  assert.equal(org.name, 'WS team');
  assert.equal(org.created_by_principal_id, principalId);
  const mem = await su.query(`SELECT role FROM identity.organization_member WHERE org_id = $1 AND principal_id = $2`, [orgId, principalId]);
  assert.equal(mem.rows[0]?.role, 'owner', 'workspace owner is the org owner');
});

test('ensure_solo_org is idempotent — a second call returns the SAME org, makes no new one', async () => {
  const { wsId } = await seedWorkspace('team');
  const first = (await su.query(`SELECT workspace.ensure_solo_org($1) AS org_id`, [wsId])).rows[0].org_id as string;
  orgIds.push(first);
  const before = (await su.query(`SELECT count(*)::int AS n FROM identity.organization`)).rows[0].n as number;
  const second = (await su.query(`SELECT workspace.ensure_solo_org($1) AS org_id`, [wsId])).rows[0].org_id as string;
  const after2 = (await su.query(`SELECT count(*)::int AS n FROM identity.organization`)).rows[0].n as number;
  assert.equal(second, first, 'same org id');
  assert.equal(after2, before, 'no new org created');
});

test('a personal space is NOT org-grouped (ensure_solo_org → NULL, org_id stays null)', async () => {
  const { wsId } = await seedWorkspace('personal');
  assert.equal((await su.query(`SELECT workspace.ensure_solo_org($1) AS org_id`, [wsId])).rows[0].org_id, null, 'personal → no org');
  assert.equal((await su.query(`SELECT org_id FROM workspace.workspaces WHERE id = $1`, [wsId])).rows[0].org_id, null, 'personal workspace.org_id stays null');
});

test('ON DELETE RESTRICT — an org cannot be dropped while it still parents a workspace', async () => {
  const { wsId } = await seedWorkspace('team');
  const orgId = (await su.query(`SELECT workspace.ensure_solo_org($1) AS org_id`, [wsId])).rows[0].org_id as string;
  orgIds.push(orgId);
  await assert.rejects(
    () => su.query(`DELETE FROM identity.organization WHERE id = $1`, [orgId]),
    /violates foreign key|RESTRICT|still referenced/i,
    'deleting a parent org is RESTRICTed',
  );
});
