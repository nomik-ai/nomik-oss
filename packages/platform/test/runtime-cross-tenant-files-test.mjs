#!/usr/bin/env node
// FIX-2 F-HIGH-1 cross-tenant file-path test.
//
// Pre-FIX-2: when AGENT_WORKSPACE_RESOLVER.get(id) returned undefined (cold-
// start, missing session row, anything), SharedWorkspaceConfig.getAgentPath
// silently returned the legacy flat layout `<base>/agents/<id>`. Two agents
// with the same id in different workspaces then shared a single host dir —
// member of workspace A could write a file and member of workspace B could
// read it. Reproduced live in docs/qa-reports/api/runtime-api.md F-HIGH-1.
//
// This test exercises the path resolution layer that all 4 mount consumers
// (container bind, file API, fs watcher, NATS gateway) call into:
//   1. `getAgentPath` REJECTS missing workspaceId (no flat fallback).
//   2. Two agents in two workspaces produce two distinct workspace-scoped paths.
//   3. The PG-backed resolver returns the agent's real workspace, not a guess.
//   4. An agent id absent from agent.agents throws AgentWorkspaceUnresolvable.
//
// Compiled JS is loaded from the runtime-api `dist/` so this test can run
// without TypeScript tooling; CI's db-isolation job runs `pnpm build` on
// runtime-api before invoking this gate.
//
// Usage: pnpm --filter @nomik/platform run test:cross-tenant-files
// Env: SUPERUSER_DATABASE_URL (seed/teardown), CONSOLIDATED_DB, PGHOST/PGPORT.

import pg from 'pg';
import { Database, silentLogger } from '@nomik/platform';
import {
  AgentWorkspaceResolver,
  AgentWorkspaceUnresolvableError,
} from '../../../services/runtime-api/dist/config/AgentWorkspaceResolver.js';
import { SHARED_WORKSPACE_CONFIG } from '../../../services/runtime-api/dist/config/SharedWorkspaceConfig.js';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;

const WS_A = '55555555-5555-5555-5555-555555555555';
const WS_B = '66666666-6666-6666-6666-666666666666';
const AGENT_A = 'aaaa1111-1111-1111-1111-111111111111';
const AGENT_B = 'bbbb2222-2222-2222-2222-222222222222';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Seed: two workspaces + two agents in two different workspaces.
  const u = await su.query(`SELECT id FROM auth.users LIMIT 1`);
  if (u.rows.length === 0) throw new Error('no users to own the test workspaces');
  const ownerId = u.rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'xtenant-A',$3),($2,'xtenant-B',$3)
     ON CONFLICT (id) DO NOTHING`,
    [WS_A, WS_B, ownerId],
  );
  await su.query(
    `INSERT INTO agent.agents (id, name, owner_id, workspace_id) VALUES ($1,'agent-xtenant-A',$3,$4),($2,'agent-xtenant-B',$3,$5)
     ON CONFLICT (id) DO NOTHING`,
    [AGENT_A, AGENT_B, ownerId, WS_A, WS_B],
  );

  const db = new Database({ url: OWNER_URL }, silentLogger());

  // ── 1. getAgentPath rejects missing workspaceId ─────────────────────────────
  let pathThrows = false;
  try {
    SHARED_WORKSPACE_CONFIG.getAgentPath(AGENT_A, '');
  } catch {
    pathThrows = true;
  }
  check('getAgentPath: empty workspaceId throws (no flat-layout fallback)', pathThrows);

  // ── 2. Distinct workspaces produce distinct paths ───────────────────────────
  const pathA = SHARED_WORKSPACE_CONFIG.getAgentPath(AGENT_A, WS_A);
  const pathB = SHARED_WORKSPACE_CONFIG.getAgentPath(AGENT_B, WS_B);
  check('getAgentPath: WS_A and WS_B produce distinct paths', pathA !== pathB);
  check('getAgentPath: WS_A path contains WS_A id', pathA.includes(WS_A));
  check('getAgentPath: WS_B path contains WS_B id', pathB.includes(WS_B));
  check('getAgentPath: WS_A path does NOT contain the legacy flat /agents/<id> shape',
    !pathA.match(/[/]agents[/][a-f0-9-]+$/) || pathA.includes(WS_A));

  // ── 3. PG-backed resolver returns the agent's real workspace ───────────────
  const resolver = new AgentWorkspaceResolver();
  resolver.setDatabase(db);
  const wA = await resolver.getOrLoad(AGENT_A);
  const wB = await resolver.getOrLoad(AGENT_B);
  check('resolver.getOrLoad(AGENT_A) returns WS_A', wA === WS_A);
  check('resolver.getOrLoad(AGENT_B) returns WS_B', wB === WS_B);

  // ── 4. Cache hit after the first miss ──────────────────────────────────────
  // (Detected by clearing the DB pointer; the resolver should still answer
  // from cache without a DB query.)
  resolver.setDatabase(null);
  const wAcached = resolver.get(AGENT_A);
  check('resolver.get(AGENT_A) returns cached WS_A (no DB call)', wAcached === WS_A);
  resolver.setDatabase(db); // restore for the next assertion

  // ── 5. Unknown agent → AgentWorkspaceUnresolvableError ─────────────────────
  let unresolvedThrew = false;
  let isCorrectErrorType = false;
  try {
    await resolver.getOrLoad('99999999-0000-0000-0000-000000000000');
  } catch (e) {
    unresolvedThrew = true;
    isCorrectErrorType = e instanceof AgentWorkspaceUnresolvableError;
  }
  check('resolver.getOrLoad(unknown) throws', unresolvedThrew);
  check('resolver.getOrLoad(unknown) throws AgentWorkspaceUnresolvableError', isCorrectErrorType);

  // ── 6. requireSync throws on cold-cache miss (no silent fallback) ──────────
  const coldResolver = new AgentWorkspaceResolver();
  let syncThrows = false;
  try {
    coldResolver.requireSync(AGENT_A);
  } catch (e) {
    syncThrows = e instanceof AgentWorkspaceUnresolvableError;
  }
  check('resolver.requireSync(uncached) throws AgentWorkspaceUnresolvableError', syncThrows);

  // ── 7. Cross-tenant probe — pre-fix bleed shape ────────────────────────────
  // The pre-fix bleed: two callers with the same agentId in different workspaces
  // would have shared the flat `<base>/agents/<id>` path. We verify the post-fix
  // contract by asserting that a non-existent agent CANNOT produce a path —
  // the resolver throws + getAgentPath throws on the empty string. Combined,
  // there's no code path that returns a "default" location.
  let bleedClosed = false;
  try {
    const guess = SHARED_WORKSPACE_CONFIG.getAgentPath('does-not-exist', '');
    console.error(`  bleed exposure: getAgentPath returned ${guess} for empty workspaceId`);
  } catch {
    bleedClosed = true;
  }
  check('cross-tenant bleed: empty workspaceId surface is closed', bleedClosed);

  await db.close();
  await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGENT_A, AGENT_B]]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ cross-tenant file-path gate FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ cross-tenant file-path gate holds: legacy flat layout is closed; agent paths are workspace-scoped end-to-end');
}

main().catch((e) => {
  console.error('runtime-cross-tenant-files-test error:', e.message);
  process.exit(1);
});
