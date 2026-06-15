#!/usr/bin/env tsx
// next-UX P6 (P6-D) — workspace.module_config (mig 221): the per-workspace INSTALLED registry. Drives the
// table under the D50 APP ROLE (RLS-subject) with the workspace GUC set, proving install/uninstall round-trip
// AND that FORCE RLS isolates installs per workspace (B never sees / can't write A's). This is the security
// boundary; the resolveModuleState install-gate is covered by test:suite-resolver.
//
// Env: SUPERUSER_DATABASE_URL (seed/teardown) + ORG_TEST_APP_URL (app role). Run: test:module-config

const SUPER = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';
const APP = process.env.ORG_TEST_APP_URL || 'postgresql://agentworkspace_app:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'crypto';

const su = new pg.Client({ connectionString: SUPER });
const app = new pg.Client({ connectionString: APP });
const wsIds: string[] = [];
const userIds: string[] = [];

async function seedWs(): Promise<string> {
  const email = `modcfg-${crypto.randomUUID()}@x.io`;
  const u = await su.query(`INSERT INTO auth.users (email, password_hash, display_name) VALUES ($1, '', 'Owner') RETURNING id`, [email]);
  userIds.push(u.rows[0].id);
  const w = await su.query(`INSERT INTO workspace.workspaces (name, owner_id, kind) VALUES ('WS', $1, 'team') RETURNING id`, [u.rows[0].id]);
  wsIds.push(w.rows[0].id);
  return w.rows[0].id;
}
const bind = (ws: string) => app.query(`SELECT set_config('app.current_workspace', $1, false)`, [ws]);
const installed = async () => (await app.query(`SELECT module_id FROM workspace.module_config ORDER BY module_id`)).rows.map((r) => r.module_id);

before(async () => { await su.connect(); await app.connect(); });
after(async () => {
  if (wsIds.length) await su.query(`DELETE FROM workspace.module_config WHERE workspace_id = ANY($1)`, [wsIds]);
  if (wsIds.length) await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [wsIds]);
  if (userIds.length) await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [userIds]);
  await app.end(); await su.end();
});

test('install → it shows · uninstall → it is gone (idempotent)', async () => {
  const a = await seedWs();
  await bind(a);
  assert.deepEqual(await installed(), []);
  await app.query(`INSERT INTO workspace.module_config (workspace_id, module_id, status) VALUES ($1, 'crm', 'installed')
                   ON CONFLICT (workspace_id, module_id) DO UPDATE SET status = 'installed'`, [a]);
  assert.deepEqual(await installed(), ['crm']);
  const del = await app.query(`DELETE FROM workspace.module_config WHERE workspace_id = $1 AND module_id = 'crm'`, [a]);
  assert.equal(del.rowCount, 1);
  assert.deepEqual(await installed(), []);
});

test('FORCE RLS — workspace B never sees workspace A’s installs', async () => {
  const a = await seedWs();
  const b = await seedWs();
  await bind(a);
  await app.query(`INSERT INTO workspace.module_config (workspace_id, module_id, status) VALUES ($1, 'analytics', 'installed')`, [a]);
  assert.deepEqual(await installed(), ['analytics'], 'A sees its own');
  await bind(b);
  assert.deepEqual(await installed(), [], 'B sees nothing of A');
});

test('FORCE RLS WITH CHECK — B cannot install on A’s behalf', async () => {
  const a = await seedWs();
  const b = await seedWs();
  await bind(b);
  await assert.rejects(
    () => app.query(`INSERT INTO workspace.module_config (workspace_id, module_id, status) VALUES ($1, 'crm', 'installed')`, [a]),
    /row-level security|policy/i,
    'inserting a row for another workspace violates the WITH CHECK',
  );
});
