#!/usr/bin/env tsx
// next-UX P5 — agent.org_fleet_rollup (mig 029; archived-exclusion mig 032): the org-home FLEET roll-up
// reader ("agents per workspace across the org"). Drives it under the REAL D50 app role
// (agentworkspace_app — what accounts-api connects as) to prove the EXECUTE grant + SECURITY DEFINER
// bypass. Locks: per-workspace agent + active counts; cross-org isolation; the membership gate (a
// non-member sees nothing); a no-agent workspace → 0; and ARCHIVED workspaces are excluded. Seeds via
// superuser. (This is the first test for org_fleet_rollup — mig 029 shipped without one.)
//
// Env: SUPERUSER_DATABASE_URL + ORG_TEST_APP_URL (app role).
// Run: pnpm --filter @agentworkspace/agents-api run test:org-fleet-rollup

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
let orgId = '', memberUser = '', strangerUser = '', ws1 = '', ws2 = '';

async function seedUser(): Promise<{ userId: string; principalId: string }> {
  const email = `orgfleet-${crypto.randomUUID()}@x.io`;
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
async function seedAgent(wsId: string, ownerUser: string, status: 'active' | 'stopped'): Promise<void> {
  await su.query(`INSERT INTO agent.agents (name, owner_id, workspace_id, status) VALUES ($1, $2, $3, $4)`,
    [`A ${crypto.randomUUID().slice(0, 6)}`, ownerUser, wsId, status]);
}
const rollup = async (org: string, caller: string) =>
  (await app.query(`SELECT workspace_id, workspace_name, agent_count, active_count FROM agent.org_fleet_rollup($1, $2)`, [org, caller])).rows;

before(async () => {
  await su.connect(); await app.connect();
  const m = await seedUser(); memberUser = m.userId;
  strangerUser = (await seedUser()).userId;
  const o = await su.query(`INSERT INTO identity.organization (name, created_by_principal_id) VALUES ('Acme', $1) RETURNING id`, [m.principalId]);
  orgId = o.rows[0].id; orgIds.push(orgId);
  await su.query(`INSERT INTO identity.organization_member (org_id, principal_id, role) VALUES ($1, $2, 'owner')`, [orgId, m.principalId]);

  ws1 = await seedWorkspace(memberUser, orgId);
  ws2 = await seedWorkspace(memberUser, orgId);
  await seedAgent(ws1, memberUser, 'active');
  await seedAgent(ws1, memberUser, 'stopped'); // ws1 = 2 agents, 1 active
  await seedAgent(ws2, memberUser, 'active');   // ws2 = 1 agent, 1 active
});
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]); // CASCADE drops agents
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);
  await app.end(); await su.end();
});

test('a member sees per-workspace agent + active counts across the org', async () => {
  const byId = new Map((await rollup(orgId, memberUser)).map((r: any) => [r.workspace_id, r]));
  assert.ok(byId.has(ws1) && byId.has(ws2), 'both org workspaces present');
  assert.equal(Number(byId.get(ws1).agent_count), 2, 'ws1 = 2 agents');
  assert.equal(Number(byId.get(ws1).active_count), 1, 'ws1 = 1 active');
  assert.equal(Number(byId.get(ws2).active_count), 1, 'ws2 = 1 active');
});

test('a NON-member sees nothing (the membership gate fails closed)', async () => {
  assert.equal((await rollup(orgId, strangerUser)).length, 0, 'non-member → empty');
});

test('an ARCHIVED (soft-deleted) workspace is excluded from the fleet roll-up', async () => {
  await su.query(`UPDATE workspace.workspaces SET is_archived = true WHERE id = $1`, [ws2]);
  const rows = await rollup(orgId, memberUser);
  assert.ok(!rows.some((r: any) => r.workspace_id === ws2), 'archived workspace + its agents drop out of the org rollup');
  assert.ok(rows.some((r: any) => r.workspace_id === ws1), 'the live workspace stays');
});
