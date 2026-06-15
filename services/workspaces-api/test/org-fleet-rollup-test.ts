#!/usr/bin/env tsx
// next-UX P5 — agent.org_fleet_rollup (agents-api mig 029): the org-home FLEET roll-up reader. Drives
// it under the REAL D50 app role (agentworkspace_app — what accounts-api connects as) to prove the
// EXECUTE grant + SECURITY DEFINER bypass. Locks: per-workspace agent counts (total + active) across
// the org; cross-org isolation (a different org's workspace excluded); the membership gate (non-member
// → nothing); a no-agent workspace → 0. Same-DB cross-schema (agent + workspace + identity), seeded via
// the superuser. (The fn lives in an agents-api migration, but the workspaces-api CI job migrates all
// services so it's present here.)
//
// Env: SUPERUSER_DATABASE_URL + ORG_TEST_APP_URL (app role).
// Run: pnpm --filter @agentworkspace/workspaces-api run test:org-fleet-rollup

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
const agentIds: string[] = [];
let orgId = '', memberUser = '', strangerUser = '', ws1 = '', ws2 = '', wsOther = '';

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
async function seedAgent(wsId: string, status: string): Promise<void> {
  const a = await su.query(`INSERT INTO agent.agents (name, owner_id, workspace_id, status) VALUES ($1, $2, $3, $4) RETURNING id`, [`A-${crypto.randomUUID().slice(0, 6)}`, crypto.randomUUID(), wsId, status]);
  agentIds.push(a.rows[0].id);
}
const fleet = async (org: string, caller: string) =>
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
  wsOther = await seedWorkspace(memberUser, null); // not in the org — must be excluded
  await seedAgent(ws1, 'active'); await seedAgent(ws1, 'active'); await seedAgent(ws1, 'stopped'); // ws1: 3 total, 2 active
  await seedAgent(ws2, 'active'); // ws2: 1 total, 1 active
  for (let i = 0; i < 5; i++) await seedAgent(wsOther, 'active'); // wsOther: 5 — must NOT count
});
after(async () => {
  if (agentIds.length) await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [agentIds]);
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);
  if (orgIds.length) await su.query(`DELETE FROM identity.organization WHERE id = ANY($1)`, [orgIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);
  await app.end(); await su.end();
});

test('a member sees per-workspace agent counts (total + active) across the org; a different org excluded', async () => {
  const rows = await fleet(orgId, memberUser);
  const byId = new Map(rows.map((r: any) => [r.workspace_id, r]));
  assert.ok(byId.has(ws1) && byId.has(ws2), 'both org workspaces present');
  assert.ok(!byId.has(wsOther), 'a workspace in no org is NOT in the rollup');
  assert.equal(Number(byId.get(ws1).agent_count), 3, 'ws1 = 3 agents');
  assert.equal(Number(byId.get(ws1).active_count), 2, 'ws1 = 2 active');
  assert.equal(Number(byId.get(ws2).agent_count), 1);
  assert.equal(Number(byId.get(ws2).active_count), 1);
});

test('a NON-member sees nothing (the membership gate fails closed)', async () => {
  assert.equal((await fleet(orgId, strangerUser)).length, 0, 'non-member → empty');
});

test('a workspace in the org with no agents shows 0 (LEFT JOIN)', async () => {
  const ws3 = await seedWorkspace(memberUser, orgId);
  const r3 = (await fleet(orgId, memberUser)).find((r: any) => r.workspace_id === ws3);
  assert.ok(r3, 'no-agent workspace still listed');
  assert.equal(Number(r3.agent_count), 0, 'no agents → 0');
});
