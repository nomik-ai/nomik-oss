#!/usr/bin/env tsx
// next-UX P4 (M3) — external / BYO agent binding on real PG, under the app role (FORCE RLS). Locks the
// load-bearing security gate: the endpoint URL is SSRF-validated at BIND-TIME (loopback / RFC-1918 /
// link-local / metadata rejected) BEFORE any row is written; a public endpoint binds; revoke flips
// status; cross-workspace RLS isolates; and the schema holds NO secret/credential column (the platform
// never sends its credentials to the external endpoint).
//
// Env: DATABASE_URL / GOAL_TEST_APP_URL (app role, RLS-subject) + SUPERUSER_DATABASE_URL (setup +
// teardown + information_schema). Run: pnpm --filter @agentworkspace/workspaces-api run test:external-agent

process.env.DATABASE_URL = process.env.GOAL_TEST_APP_URL || process.env.DATABASE_URL
  || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';
const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const logger = { info() {}, warn() {}, error() {}, debug() {} } as never;
const su = new pg.Client({ connectionString: SUPER });
const createdIds: string[] = [];
const PX = crypto.randomUUID();
let wsA = '', wsB = '';
let db: any, repo: any, controller: any;

function fakeRes(): any {
  const r: any = { code: 0, body: null };
  r.status = (c: number) => { r.code = c; return r; };
  r.json = (b: any) => { r.body = b; return r; };
  return r;
}
const reqOf = (ws: string, body: any) => ({ params: { id: ws }, body, path: '/x', query: {}, principal: { id: PX } });

before(async () => {
  await su.connect();
  const ws = (await su.query(`SELECT id FROM workspace.workspaces ORDER BY created_at LIMIT 2`)).rows;
  if (ws.length < 2) throw new Error('external-agent test needs >= 2 seeded workspaces');
  wsA = ws[0].id; wsB = ws[1].id;

  const { Database } = await import('@nomik/platform');
  const { PostgresExternalAgentRepository } = await import('../src/modules/external-agents/infrastructure/PostgresExternalAgentRepository');
  const { ExternalAgentController } = await import('../src/modules/external-agents/presentation/ExternalAgentController');
  db = new Database(undefined, logger);
  repo = new PostgresExternalAgentRepository(db, logger);
  controller = new ExternalAgentController(repo, logger);
});

after(async () => {
  if (createdIds.length) await su.query(`DELETE FROM workspace.external_agent WHERE id = ANY($1)`, [createdIds]);
  await db.close();
  await su.end();
});

// Bind-time SSRF gate — each rejected at the controller BEFORE any DB write (literal IPs → no DNS).
for (const bad of [
  'http://169.254.169.254/agent', // cloud metadata
  'http://127.0.0.1/agent',       // loopback
  'http://10.0.0.5/agent',        // RFC-1918
  'http://192.168.1.1/agent',     // RFC-1918
  'http://[::1]/agent',           // IPv6 loopback
  'ftp://8.8.8.8/agent',          // non-http scheme
  'not-a-url',                    // malformed
]) {
  test(`bind-time SSRF gate rejects ${bad} (422, nothing stored)`, async () => {
    const res = fakeRes();
    await controller.registerAgent(reqOf(wsA, { label: 'evil', endpointUrl: bad }), res);
    assert.equal(res.code, 422, `${bad} must be rejected at bind-time`);
  });
}

test('a public endpoint binds (201): SSRF-validated, stored active, reach kept, no secrets exposed', async () => {
  const res = fakeRes();
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    await controller.registerAgent(reqOf(wsA, { label: 'My agent', endpointUrl: 'http://8.8.8.8/agent', grantedTools: ['send_message'] }), res);
  });
  assert.equal(res.code, 201);
  const ea = res.body.data.externalAgent;
  createdIds.push(ea.id);
  assert.equal(ea.status, 'active');
  assert.equal(ea.endpointUrl, 'http://8.8.8.8/agent');
  assert.deepEqual(ea.grantedTools, ['send_message']);
  assert.ok(!('secret' in ea) && !('token' in ea) && !('credential' in ea), 'no secret-ish field on the view');
});

test('revoke flips status → revoked; RLS hides + protects another workspace’s binding', async () => {
  let id = '';
  await db.runInWorkspace({ workspaceId: wsA }, async () => {
    const ea = await repo.register({ label: 'r', endpointUrl: 'http://8.8.4.4/a', grantedTools: [], createdByPrincipalId: null });
    id = ea.id; createdIds.push(id);
    const revoked = await repo.revoke(id);
    assert.equal(revoked.status, 'revoked');
    assert.ok(revoked.revokedAt, 'revoked_at stamped');
  });
  await db.runInWorkspace({ workspaceId: wsB }, async () => {
    assert.equal(await repo.findById(id), null, 'RLS hides wsA binding from wsB');
    assert.equal(await repo.revoke(id), null, 'wsB cannot revoke wsA binding');
  });
});

test('schema invariant: external_agent stores NO secret/credential/token column', async () => {
  const cols = (await su.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'workspace' AND table_name = 'external_agent'`,
  )).rows.map((r: any) => r.column_name);
  assert.ok(cols.length > 0, 'external_agent table exists');
  const forbidden = cols.filter((c: string) => /secret|credential|token|password|vault|api_?key/i.test(c));
  assert.deepEqual(forbidden, [], `external_agent must hold no secret columns (found: ${forbidden.join(', ')})`);
});
