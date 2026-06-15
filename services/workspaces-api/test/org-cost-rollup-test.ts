#!/usr/bin/env tsx
// next-UX P5 — workspace.org_cost_rollup (mig 215; archived-exclusion + org_has_active_workspace mig 227):
// the org-home cost roll-up reader. Drives it under the REAL D50 app role (agentworkspace_app — what
// accounts-api connects as) to prove the EXECUTE grant + SECURITY DEFINER bypass. Locks: per-workspace
// spend across the org's workspaces; cross-org isolation (a workspace in a DIFFERENT org is excluded);
// the membership gate (a non-member sees nothing); a no-cost workspace → 0; and ARCHIVED workspaces are
// excluded (both the rollup and the org_has_active_workspace promotable predicate). Seeds via superuser.
//
// Env: SUPERUSER_DATABASE_URL + ORG_TEST_APP_URL (app role).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:org-cost-rollup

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
let orgId = '', memberUser = '', strangerUser = '', ws1 = '', ws2 = '', wsOther = '';

async function seedUser(): Promise<{ userId: string; principalId: string }> {
  const email = `orgcost-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'U') RETURNING id`, [email]);
  const userId = u.rows[0].id as string;
  const p = await su.query(`INSERT INTO identity.principals (type, user_id, display_name) VALUES ('human', $1, 'U') RETURNING id`, [userId]);
  userIds.push(userId);
  return { userId, principalId: p.rows[0].id as string };
}
async function seedWorkspace(ownerUser: string, org: string | null): Promise<string> {
  const w = await su.query(`INSERT INTO workspace.workspaces (name, owner_id, kind, org_id) VALUES ($1, $2, 'team', $3) RETURNING id`, [`WS ${crypto.randomUUID().slice(0, 6)}`, ownerUser, org]);
  wsIds.push(w.rows[0].id);
  return w.rows[0].id as string;
}
async function seedCost(wsId: string, costUsd: number, tokIn: number, tokOut: number): Promise<void> {
  await su.query(
    `INSERT INTO workspace.cost_rollup (workspace_id, bucket_day, agent_id, model, cost_usd, tokens_in, tokens_out, turn_count)
     VALUES ($1, '2026-06-01', $2, $3, $4, $5, $6, 1)`,
    [wsId, crypto.randomUUID(), `m-${crypto.randomUUID().slice(0, 6)}`, costUsd, tokIn, tokOut],
  );
}
const rollup = async (org: string, caller: string) =>
  (await app.query(`SELECT workspace_id, workspace_name, cost_usd_cents, tokens_in, tokens_out FROM workspace.org_cost_rollup($1, $2)`, [org, caller])).rows;
const hasActive = async (org: string, caller: string): Promise<boolean> =>
  (await app.query(`SELECT workspace.org_has_active_workspace($1, $2) AS r`, [org, caller])).rows[0].r;

before(async () => {
  await su.connect(); await app.connect();
  const m = await seedUser(); memberUser = m.userId;
  strangerUser = (await seedUser()).userId;
  const o = await su.query(`INSERT INTO identity.organization (name, created_by_principal_id) VALUES ('Acme', $1) RETURNING id`, [m.principalId]);
  orgId = o.rows[0].id; orgIds.push(orgId);
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`, [orgId, m.principalId]);

  ws1 = await seedWorkspace(memberUser, orgId);
  ws2 = await seedWorkspace(memberUser, orgId);
  wsOther = await seedWorkspace(memberUser, null); // a workspace NOT in the org — must be excluded
  await seedCost(ws1, 1.00, 100, 50);
  await seedCost(ws1, 0.50, 50, 25); // ws1 total = $1.50 → 150¢, 150 in, 75 out
  await seedCost(ws2, 0.50, 30, 10); // ws2 = 50¢
  await seedCost(wsOther, 9.00, 999, 999); // different workspace, not in the org
});
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);
  await app.end(); await su.end();
});

test('a member sees per-workspace spend across the org; a different org’s workspace is excluded', async () => {
  const rows = await rollup(orgId, memberUser);
  const byId = new Map(rows.map((r: any) => [r.workspace_id, r]));
  assert.ok(byId.has(ws1) && byId.has(ws2), 'both org workspaces present');
  assert.ok(!byId.has(wsOther), 'a workspace in no org is NOT in the rollup');
  assert.equal(Number(byId.get(ws1).cost_usd_cents), 150, 'ws1 = $1.50 → 150¢ (summed)');
  assert.equal(Number(byId.get(ws1).tokens_in), 150);
  assert.equal(Number(byId.get(ws1).tokens_out), 75);
  assert.equal(Number(byId.get(ws2).cost_usd_cents), 50, 'ws2 = 50¢');
});

test('a NON-member sees nothing (the membership gate fails closed)', async () => {
  assert.equal((await rollup(orgId, strangerUser)).length, 0, 'non-member → empty');
});

test('a workspace in the org with no cost shows 0 (LEFT JOIN)', async () => {
  const ws3 = await seedWorkspace(memberUser, orgId);
  const rows = await rollup(orgId, memberUser);
  const r3 = rows.find((r: any) => r.workspace_id === ws3);
  assert.ok(r3, 'no-cost workspace still listed');
  assert.equal(Number(r3.cost_usd_cents), 0, 'no cost → 0');
});

test('an ARCHIVED (soft-deleted) workspace is excluded from the roll-up', async () => {
  const archived = await seedWorkspace(memberUser, orgId);
  await seedCost(archived, 5.00, 500, 500);
  await su.query(`UPDATE workspace.workspaces SET is_archived = true WHERE id = $1`, [archived]);
  const rows = await rollup(orgId, memberUser);
  assert.ok(!rows.some((r: any) => r.workspace_id === archived), 'archived workspace + its spend drop out of the org rollup');
});

test('org_has_active_workspace: true with a live workspace, false when all archived, false for a non-member', async () => {
  // memberUser owns ws1/ws2 (live) in this org.
  assert.equal(await hasActive(orgId, memberUser), true, 'org with live workspaces → true');
  assert.equal(await hasActive(orgId, strangerUser), false, 'non-member → false (membership gate)');
  // a fresh org whose only workspace is archived → false (the dangling lazy-org case).
  const { userId: u2, principalId: p2 } = await seedUser();
  const o2 = await su.query(`INSERT INTO identity.organization (name, created_by_principal_id) VALUES ('Empty', $1) RETURNING id`, [p2]);
  const org2 = o2.rows[0].id; orgIds.push(org2);
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`, [org2, p2]);
  const onlyWs = await seedWorkspace(u2, org2);
  await su.query(`UPDATE workspace.workspaces SET is_archived = true WHERE id = $1`, [onlyWs]);
  assert.equal(await hasActive(org2, u2), false, 'org whose only workspace is archived → false');
});
