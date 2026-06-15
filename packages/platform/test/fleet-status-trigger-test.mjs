#!/usr/bin/env node
// WS-CONNECTORS-PLATFORM — fleet_status trigger acceptance.
//
// Migration 102 added workspace.workspaces.fleet_status (default 'dormant')
// plus a trigger on workspace.connector_binding that flips the column to
// 'active' whenever any anthropic/openai/google binding is active for the
// workspace, and back to 'dormant' when no such binding exists.
//
// This test proves the four contracts the runtime-api fleet-execution gate
// rests on:
//
//   1) DEFAULT: a fresh workspace starts in 'dormant'.
//   2) LLM ACTIVATES: insert an active anthropic binding for WS_A → WS_A
//      flips to 'active'; WS_B (no bindings) stays 'dormant'.
//   3) NON-LLM IS INERT: insert an active stripe binding for WS_B → WS_B
//      stays 'dormant' (the gate fires only on LLM kinds).
//   4) REVOKE DEACTIVATES: revoke WS_A's anthropic binding → WS_A drops
//      back to 'dormant'. Then add an active openai binding → 'active'
//      again (any LLM kind flips the gate).
//
// Usage: pnpm --filter @nomik/platform run test:fleet-status-trigger
// Env:   SUPERUSER_DATABASE_URL — DB superuser conn for seed/teardown.
//        OWNER_DATABASE_URL    — RLS-scoped @nomik/platform Database conn.
//
// Imports the workspaces-api connectors module from its dist build the same
// way test:connectors-foundation does — keeps the runtime contract honest.

import pg from 'pg';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';
import { Database, silentLogger } from '@nomik/platform';

const __dirname = dirname(fileURLToPath(import.meta.url));
const requireFromHere = createRequire(import.meta.url);

const connectorsModulePath = resolve(
  __dirname,
  '../../../services/workspaces-api/dist/modules/connectors/index.js',
);
let connectorsModule;
try {
  connectorsModule = requireFromHere(connectorsModulePath);
} catch (err) {
  console.error(
    `\n❌ Could not load workspaces-api connectors module from ${connectorsModulePath}.\n` +
      `   Run: pnpm --filter @agentworkspace/workspaces-api run build\n` +
      `   ${err.message}`,
  );
  process.exit(2);
}
const { PostgresConnectorRepository } = connectorsModule;

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL =
  process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;

const WS_A = '77777777-7777-7777-7777-777777777777';
const WS_B = '88888888-8888-8888-8888-888888888888';
const EMAIL_A = 'fleet-status-a@test.local';
const EMAIL_B = 'fleet-status-b@test.local';

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

async function fleetStatus(client, wsId) {
  const r = await client.query(`SELECT fleet_status FROM workspace.workspaces WHERE id = $1`, [wsId]);
  return r.rows[0]?.fleet_status;
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  console.log('▶ SEED: 2 users + 2 workspaces + 2 principals + memberships');
  const userA = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Fleet A','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_A],
    )
  ).rows[0].id;
  const userB = (
    await su.query(
      `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'Fleet B','x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING id`,
      [EMAIL_B],
    )
  ).rows[0].id;
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
       SELECT 'human', id, display_name FROM auth.users WHERE id = ANY($1)
       AND id NOT IN (SELECT user_id FROM identity.principals WHERE user_id IS NOT NULL)`,
    [[userA, userB]],
  );
  const pA = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userA])).rows[0]
    .id;
  const pB = (await su.query(`SELECT id FROM identity.principals WHERE user_id = $1`, [userB])).rows[0]
    .id;
  // Clean any prior test rows. Bindings cascade via FK ON DELETE CASCADE; we
  // delete the workspaces explicitly so the trigger fires correctly on a
  // pristine setup.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'fleet-A',$3),($2,'fleet-B',$4)`,
    [WS_A, WS_B, userA, userB],
  );
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
       VALUES ($1,$2,'owner'),($3,$4,'owner')
       ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [WS_A, pA, WS_B, pB],
  );

  // ── 1) DEFAULT — fresh workspace is 'dormant' ────────────────────────────
  console.log('▶ 1) Fresh workspace defaults to fleet_status=dormant');
  check(`WS_A default = dormant`, (await fleetStatus(su, WS_A)) === 'dormant');
  check(`WS_B default = dormant`, (await fleetStatus(su, WS_B)) === 'dormant');

  const db = new Database({ url: OWNER_URL }, silentLogger());
  const repo = new PostgresConnectorRepository(db);

  // ── 2) LLM ACTIVATES ─────────────────────────────────────────────────────
  console.log('▶ 2) Active anthropic binding for WS_A → WS_A flips to active');
  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    await repo.insert({
      workspaceId: WS_A,
      kind: 'anthropic',
      authMode: 'api_key',
      status: 'active',
      credentialsVaultRef: 'connector:anthropic:fleet-test',
      createdByPrincipalId: pA,
    });
  });
  check(`WS_A flipped to active`, (await fleetStatus(su, WS_A)) === 'active');
  check(`WS_B unchanged (still dormant)`, (await fleetStatus(su, WS_B)) === 'dormant');

  // ── 3) NON-LLM IS INERT ──────────────────────────────────────────────────
  console.log('▶ 3) Active stripe binding for WS_B → WS_B stays dormant');
  await db.runInWorkspace({ workspaceId: WS_B, principalId: pB }, async () => {
    await repo.insert({
      workspaceId: WS_B,
      kind: 'stripe',
      authMode: 'oauth',
      status: 'active',
      credentialsVaultRef: 'connector:stripe:fleet-test',
      createdByPrincipalId: pB,
    });
  });
  check(`WS_B stays dormant (stripe is non-LLM)`, (await fleetStatus(su, WS_B)) === 'dormant');

  // ── 4) REVOKE DEACTIVATES + RE-ACTIVATES ─────────────────────────────────
  console.log('▶ 4) Revoke WS_A anthropic → dormant; add active openai → active again');
  const wsABindings = await db.runInWorkspace(
    { workspaceId: WS_A, principalId: pA },
    async () => repo.listForWorkspace(),
  );
  const anthropicBinding = wsABindings.find((b) => b.kind === 'anthropic');
  check(`anthropic binding found in WS_A`, !!anthropicBinding);
  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    await repo.revoke(anthropicBinding.id);
  });
  check(`WS_A back to dormant after revoke`, (await fleetStatus(su, WS_A)) === 'dormant');

  await db.runInWorkspace({ workspaceId: WS_A, principalId: pA }, async () => {
    await repo.insert({
      workspaceId: WS_A,
      kind: 'openai',
      authMode: 'api_key',
      status: 'active',
      credentialsVaultRef: 'connector:openai:fleet-test',
      createdByPrincipalId: pA,
    });
  });
  check(`WS_A active again after openai insert`, (await fleetStatus(su, WS_A)) === 'active');

  await db.close();

  // Cleanup — remove the workspaces; bindings cascade via FK ON DELETE CASCADE.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.query(`DELETE FROM identity.principals WHERE id = ANY($1)`, [[pA, pB]]);
  await su.query(`DELETE FROM auth.users WHERE email = ANY($1)`, [[EMAIL_A, EMAIL_B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ fleet-status-trigger FAILED: ${failures} check(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ fleet-status-trigger PASSED: trigger flips fleet_status on LLM-kind activity');
}

main().catch((err) => {
  console.error('test crashed:', err);
  process.exit(1);
});
