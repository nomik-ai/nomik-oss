#!/usr/bin/env node
// CHAT-LEAK cross-tenant channel-metadata isolation test.
//
// Pre-fix: `ChannelStore` was a process-global `Map<string, Channel>` persisted
// to a single `.agent-chat-meta.json` file in runtime-api's cwd. Any group
// created in workspace A appeared in workspace B's `listChannels`. The
// `getGroupForCaller` admit-on-NULL-workspaceId pass-through compounded this
// for legacy entries (`if (group.workspaceId && callerWs && ...) return null`
// → admits when either side is NULL). Live evidence at probe time: workspace
// `786d0c91…` saw 8 leaked groups (product, platform, agent, leads, Gmail,
// AWS Ctrl, Papa, "New Collaboration Channel") created 2026-05-21 from
// throwaway fleet seeds with no workspaceId. See
// docs/qa-reports/post-fix/CHAT-LEAK-validation.md.
//
// This test locks in the post-fix contract — chat metadata (groups + aliases)
// is per-workspace KV inside the workspace's own NATS account, so the
// isolation is account-boundary-enforced at the broker level. The store API
// requires `wsId` on every read/write — making cross-tenant access
// structurally impossible.
//
// Layers exercised:
//   1. ChannelStore direct: writes in wsA invisible to listGroups(wsB)
//   2. Gateway integration: listChannels(wsA) returns only wsA's groups +
//      its own #general; wsB never sees wsA's groups.
//   3. Cross-tenant reads: getChannel/deleteChannel/postToChannel/
//      getChannelMessages on wsA's groupId from wsB → not-found / no-op.
//   4. Message-data isolation: post in wsA, read in wsB → empty (NATS
//      account-boundary enforcement — proves account-per-tenant still holds).
//
// Compiled JS is loaded from the runtime-api `dist/` so this test runs
// without the TS toolchain. CI's db-isolation job rebuilds runtime-api before
// invoking this gate (sibling to test:cross-tenant-files).
//
// Usage: pnpm --filter @nomik/platform run test:cross-tenant-channels
// Env:
//   SUPERUSER_DATABASE_URL   seed/teardown (defaults to local dev super)
//   OWNER_DATABASE_URL       app role (defaults to local dev app role)
//   NATS_URL                 broker (defaults to nats://localhost:4222)
//   NATS_OPERATOR_SEED       deployment-root operator seed; auto-loaded from
//                            infra/nats/operator.seed if env unset.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  Database,
  generateAccount,
  encryptSecret,
  getTierLimits,
  silentLogger,
} from '@nomik/platform';
import { ChannelStore } from '../../../services/runtime-api/dist/infrastructure/messaging/ChannelStore.js';
import { WorkspaceNatsPool } from '../../../services/runtime-api/dist/infrastructure/messaging/WorkspaceNatsPool.js';
import { NatsAgentMessagingGateway } from '../../../services/runtime-api/dist/infrastructure/messaging/NatsAgentMessagingGateway.js';
import { operatorContext } from '../../../services/runtime-api/dist/infrastructure/messaging/operatorContext.js';
import { NatsAccountPusher } from '../../../services/workspaces-api/dist/infrastructure/nats/NatsAccountPusher.js';
import { WorkspaceGeneralChannel } from '../../../services/workspaces-api/dist/infrastructure/nats/WorkspaceGeneralChannel.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../../..');

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;

// Auto-load both NATS seeds from the dev-default location so the test works
// on a freshly-bootstrapped checkout without manual env setup. Operator seed
// signs the per-workspace account; sys seed authenticates the broker's
// $SYS.REQ.CLAIMS.UPDATE call that registers the account JWT with the full
// resolver — without that registration the broker rejects every connect with
// AUTHORIZATION_VIOLATION.
function loadSeed(name, filename) {
  if (process.env[name]) return;
  const p = resolve(ROOT, 'infra/nats', filename);
  if (existsSync(p)) process.env[name] = readFileSync(p, 'utf8').trim();
}
loadSeed('NATS_OPERATOR_SEED', 'operator.seed');
loadSeed('NATS_SYS_ACCOUNT_SEED', 'sys.seed');
for (const v of ['NATS_OPERATOR_SEED', 'NATS_SYS_ACCOUNT_SEED']) {
  if (!process.env[v]) {
    console.error(`${v} is not set and infra/nats/* file is missing.`);
    console.error('Run `./scripts/dev/bootstrap-dev.sh` first.');
    process.exit(2);
  }
}
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';

const WS_A = 'aaaa1111-cccc-cccc-cccc-cccccccccc01';
const WS_B = 'bbbb2222-cccc-cccc-cccc-cccccccccc02';
const OP_A = 'cccc3333-cccc-cccc-cccc-cccccccccc01';  // human operator in wsA
const OP_B = 'cccc4444-cccc-cccc-cccc-cccccccccc02';  // human operator in wsB
const AGT_X = 'dddd5555-cccc-cccc-cccc-cccccccccc01'; // agent in wsA (member of test groups)
const AGT_Y = 'eeee6666-cccc-cccc-cccc-cccccccccc02'; // agent in wsB

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

/** Insert a workspace + mint its NATS account + push the account JWT to the
 *  broker so the per-workspace user JWTs minted at pool-open authenticate.
 *  Matches workspaces-api's create+pushOne path. Idempotent: a re-run with
 *  the same wsId leaves the prior account in place; the pushOne is also
 *  idempotent (broker no-ops a re-push of the same JWT). */
async function ensureWorkspaceWithNatsAccount(su, pusher, wsId, name, ownerId) {
  // Bind app.current_workspace before the INSERT so the AFTER INSERT trigger
  // seed_oracle_quota (migration 103, SECURITY DEFINER as agentworkspace_app
  // — not bypassrls under CI's D50 lockdown) passes the FORCE-RLS insert
  // policy on workspace.oracle_quota.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO NOTHING`,
    [wsId, name, ownerId],
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  const r = await su.query(
    `SELECT nats_account_jwt FROM workspace.workspaces WHERE id = $1`,
    [wsId],
  );
  let jwt = r.rows[0]?.nats_account_jwt;
  if (!jwt) {
    const account = await generateAccount(process.env.NATS_OPERATOR_SEED, wsId, {
      limits: getTierLimits('free'),
    });
    const seedCiphertext = encryptSecret(account.seed, wsId);
    await su.query(
      `UPDATE workspace.workspaces
          SET nats_account_public_key      = $1,
              nats_account_jwt             = $2,
              nats_account_seed_ciphertext = $3
          WHERE id = $4`,
      [account.publicKey, account.jwt, seedCiphertext, wsId],
    );
    jwt = account.jwt;
  }
  // Push to the broker's resolver. Without this, the broker rejects every
  // per-workspace user-JWT connection with AUTHORIZATION_VIOLATION because
  // it's never seen the account.
  await pusher.pushOne(jwt, wsId);
}

/** Run a unit of work inside a per-request operator context (mirrors how the
 *  runtime-api auth middleware binds the ALS before any gateway call). */
function asOperator(workspaceId, principalId, principalName, fn) {
  return operatorContext.run({ principalId, principalName, workspaceId }, fn);
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  const u = await su.query(`SELECT id FROM auth.users LIMIT 1`);
  if (u.rows.length === 0) throw new Error('no users to own the test workspaces');
  const ownerId = u.rows[0].id;

  const pusher = new NatsAccountPusher(null /* unused for pushOne */, NATS_URL, {
    systemAccountSeed: process.env.NATS_SYS_ACCOUNT_SEED,
  });
  await ensureWorkspaceWithNatsAccount(su, pusher, WS_A, 'xtenant-chan-A', ownerId);
  await ensureWorkspaceWithNatsAccount(su, pusher, WS_B, 'xtenant-chan-B', ownerId);

  // The gateway classifies humans via its humanPrincipals cache, primed at
  // start() by seedHumansFromDb() — a scan of type-human identity.principals
  // rows keyed on user_id. Seed the three operator ids as REAL users + human
  // principals (user_id = the operator id) BEFORE gateway.start(), or
  // composeMembers re-tags the persisted #general humans as kind:'agent'.
  const SECOND_OP_SEED = 'cccc5555-cccc-cccc-cccc-cccccccccc99';
  for (const [opId, label] of [[OP_A, 'op-a'], [OP_B, 'op-b'], [SECOND_OP_SEED, 'op-second']]) {
    await su.query(
      `INSERT INTO auth.users (id, email, display_name, password_hash)
       VALUES ($1, $2, $3, 'x') ON CONFLICT (id) DO NOTHING`,
      [opId, `xtenant-${label}@test.local`, label],
    );
    await su.query(
      `INSERT INTO identity.principals (type, user_id, display_name)
       VALUES ('human', $1, $2) ON CONFLICT (user_id) DO NOTHING`,
      [opId, label],
    );
  }

  // Seed two agents (one per workspace) so listChannels' DM enumeration has
  // something concrete to walk for the operator↔agent DM branch.
  await su.query(
    `INSERT INTO agent.agents (id, name, owner_id, workspace_id)
     VALUES ($1, 'agt-x', $3, $4), ($2, 'agt-y', $3, $5)
     ON CONFLICT (id) DO NOTHING`,
    [AGT_X, AGT_Y, ownerId, WS_A, WS_B],
  );

  const db = new Database({ url: OWNER_URL }, silentLogger());
  // servers is REQUIRED (no hidden default — the DI container injects
  // appConfig.nats.url in prod). Omitting it made nats.js fall back to
  // localhost:4222, which only worked when the CI broker happened to sit there.
  const pool = new WorkspaceNatsPool(db, NATS_URL);

  // ── Layer 1: ChannelStore direct ─────────────────────────────────────────
  // The post-fix contract: every read/write takes a wsId; data written under
  // wsA never appears in a list under wsB. The store is a thin wrapper over a
  // per-workspace NATS KV bucket inside the workspace's account. Pre-fix the
  // store was a process-global Map persisted to JSON — this test would hard-
  // fail on the constructor shape (proof the bug exists structurally).
  console.log('\nLayer 1: ChannelStore direct ──────────────');
  const store = new ChannelStore(pool);
  if (typeof store.upsertGroup !== 'function' || store.upsertGroup.length < 2) {
    throw new Error(
      'ChannelStore.upsertGroup(wsId, channel) signature missing — store is still the pre-fix process-global file-backed Map. Run Phase 2 (NATS KV migration) before this test.',
    );
  }
  const groupA1 = {
    id: 'grp.test-A-1', kind: 'group', title: 'wsA-only-group',
    members: [{ id: OP_A, kind: 'operator' }, { id: AGT_X, kind: 'agent' }],
    policy: { trigger: 'all', maxFanout: 25, allowAgentCascade: false, responder: 'lead' },
    createdAt: new Date().toISOString(), createdBy: OP_A,
    workspaceId: WS_A,
  };
  await store.upsertGroup(WS_A, groupA1);

  const listForB = await store.listGroups(WS_B);
  check(
    'ChannelStore.listGroups(wsB) excludes groups written under wsA',
    !listForB.some((g) => g.id === groupA1.id),
  );

  const listForA = await store.listGroups(WS_A);
  check(
    'ChannelStore.listGroups(wsA) includes the group written under wsA',
    listForA.some((g) => g.id === groupA1.id),
  );

  const crossGet = await store.getGroup(WS_B, groupA1.id);
  check(
    'ChannelStore.getGroup(wsB, idFromA) returns null (no cross-tenant read)',
    crossGet == null,
  );

  const inTenantGet = await store.getGroup(WS_A, groupA1.id);
  check(
    'ChannelStore.getGroup(wsA, idFromA) returns the group (in-tenant read works)',
    inTenantGet != null && inTenantGet.id === groupA1.id,
  );

  // ── Layer 2: Gateway integration via operatorContext ALS ─────────────────
  // listChannels reads operatorContext to know whose workspace it is. Same
  // path runtime-api uses on every authenticated request.
  console.log('\nLayer 2: Gateway listChannels via operatorContext ──────────────');
  // Minimal stubs for the non-channel dependencies. listAgents calls
  // sessionRepository.findByWorkspace(wsId, limit, offset) — the workspace-
  // scoped successor to findAll (cross-tenant roster fix); a missing method
  // makes the gateway degrade to the in-memory roster and silently drop the
  // persisted #general members. Other Gateway paths (recreate/clear/profile)
  // are unused by this test.
  const sessionRepoStub = {
    findAll: async () => [],
    findByWorkspace: async () => [],
    findByAgentId: async () => [],
    findActiveSessionsByAgent: async () => [],
    deleteByAgentId: async () => 0,
    countByWorkspace: async () => 0,
  };
  const containerStub = { listRunningAgents: async () => [], status: async () => ({}) };
  const ptyStub = { listSessions: async () => [] };
  const gateway = new NatsAgentMessagingGateway(
    pool, sessionRepoStub, store, containerStub, ptyStub, db,
  );
  // start() installs the per-workspace bootstrap onto the pool; that's enough
  // to bring up the channel-relay JS consumer when each workspace's account
  // gets opened by pool.get().
  await gateway.start();

  // listChannels as op-A in wsA — should see #general + the test group; NOT wsB stuff.
  const chansA = await asOperator(WS_A, OP_A, 'op-a', () => gateway.listChannels());
  const idsA = new Set(chansA.map((c) => c.id));
  check(
    'gateway.listChannels(wsA) includes the wsA test group',
    idsA.has('grp.test-A-1'),
  );
  check(
    'gateway.listChannels(wsA) includes #general',
    chansA.some((c) => c.kind === 'global'),
  );

  // listChannels as op-B in wsB — must NOT see wsA's group.
  const chansB = await asOperator(WS_B, OP_B, 'op-b', () => gateway.listChannels());
  const idsB = new Set(chansB.map((c) => c.id));
  check(
    'gateway.listChannels(wsB) EXCLUDES the wsA test group',
    !idsB.has('grp.test-A-1'),
  );

  // ── Layer 3: cross-tenant single-channel ops → not-found ─────────────────
  console.log('\nLayer 3: cross-tenant single-channel ops ──────────────');
  const xGet = await asOperator(WS_B, OP_B, 'op-b', () => gateway.getChannel('grp.test-A-1'));
  check(
    'gateway.getChannel(wsB caller, wsA-owned id) returns null',
    xGet === null || xGet === undefined,
  );

  let xDeleted = true;
  try {
    xDeleted = await asOperator(WS_B, OP_B, 'op-b', () => gateway.deleteChannel('grp.test-A-1'));
  } catch {
    xDeleted = false; // throw is acceptable — the gateway may surface a not-found error
  }
  check(
    'gateway.deleteChannel(wsB caller, wsA-owned id) does NOT silently succeed',
    xDeleted !== true,
  );

  // Confirm wsA still sees the group (xB's failed/silent delete didn't touch it).
  const stillThereA = await asOperator(WS_A, OP_A, 'op-a', () => gateway.getChannel('grp.test-A-1'));
  check(
    'gateway.getChannel(wsA, wsA-owned id) still returns the group after wsB delete attempt',
    stillThereA != null && stillThereA.id === 'grp.test-A-1',
  );

  // ── Layer 4: NATS account-boundary message isolation ─────────────────────
  // post in wsA, read in wsB → empty. This was already true via account-per-
  // tenant; the test locks in the regression gate so any "shared stream"
  // optimization gets caught.
  console.log('\nLayer 4: cross-tenant message reads ──────────────');
  await asOperator(WS_A, OP_A, 'op-a', async () => {
    await gateway.postToChannel('grp.test-A-1', 'hello from wsA', OP_A).catch(() => {});
  });
  const msgsB = await asOperator(WS_B, OP_B, 'op-b', () =>
    gateway.getChannelMessages('grp.test-A-1', 200).catch(() => []),
  );
  check(
    'gateway.getChannelMessages(wsB caller, wsA-owned id) returns 0 messages',
    Array.isArray(msgsB) && msgsB.length === 0,
  );

  // Phase 0 fix (2026-05-29): `getChannelHistory` + `getThread` had a
  // truthy-on-Promise check that silently disabled the cross-tenant throw.
  // Account scoping already prevents the data leak; the throw is UX
  // hardening (4xx vs 200/empty). Lock in that the throw FIRES for foreign
  // channelIds so a future regression of the `!await` shape is caught.
  let historyThrew = false;
  await asOperator(WS_B, OP_B, 'op-b', async () => {
    try {
      await gateway.getChannelHistory('grp.test-A-1', 50);
    } catch (err) {
      if (err && err.message === 'Channel not found') historyThrew = true;
    }
  });
  check(
    'gateway.getChannelHistory(wsB caller, wsA-owned id) throws "Channel not found"',
    historyThrew,
  );

  let threadThrew = false;
  await asOperator(WS_B, OP_B, 'op-b', async () => {
    try {
      await gateway.getThread('grp.test-A-1', 'some-root-id', 50);
    } catch (err) {
      if (err && err.message === 'Channel not found') threadThrew = true;
    }
  });
  check(
    'gateway.getThread(wsB caller, wsA-owned id) throws "Channel not found"',
    threadThrew,
  );

  // ── Layer 5: Slack-faithful #general lifecycle (workspaces-api → CHAT_GROUPS) ─
  // workspaces-api writes #general at workspace-create + maintains the member
  // list on add/remove. Test the cross-service write path end-to-end against
  // the same per-workspace bucket runtime-api reads from.
  console.log('\nLayer 5: #general lifecycle via WorkspaceGeneralChannel ──────────────');
  // natsUrl is REQUIRED (no hidden default — the container injects
  // appConfig.nats.url in prod); omitting it falls back to localhost:4222.
  const generalChannel = new WorkspaceGeneralChannel(db, console, NATS_URL);

  await generalChannel.createGeneral(WS_A, OP_A, AGT_X);
  const persistedA = await store.getGroup(WS_A, 'global');
  check(
    'createGeneral(wsA): #general record persisted in CHAT_GROUPS bucket',
    persistedA != null && persistedA.id === 'global' && persistedA.kind === 'global',
  );
  check(
    'createGeneral(wsA): initial members = owner + Nomik',
    persistedA?.members?.length === 2
      && persistedA.members.some((m) => m.id === OP_A && m.kind === 'human')
      && persistedA.members.some((m) => m.id === AGT_X && m.kind === 'agent'),
  );

  // Cross-tenant: wsB's #general (lazy-created on Layer 2's listChannels(wsB))
  // is a SEPARATE record — wsA's owner does NOT appear in wsB's members list.
  // This is the real cross-tenant property; wsB having "no record at all" only
  // held before Layer 2 triggered the lazy-create side-effect.
  const persistedB = await store.getGroup(WS_B, 'global');
  check(
    "cross-tenant: wsB's #general does NOT contain wsA's owner principal",
    persistedB == null || !persistedB.members.some((m) => m.id === OP_A),
  );

  // Simulate a member-add via the workspaces-api path.
  const SECOND_OP = 'cccc5555-cccc-cccc-cccc-cccccccccc99';
  await generalChannel.addToGeneral(WS_A, SECOND_OP, 'human');
  const afterAdd = await store.getGroup(WS_A, 'global');
  check(
    'addToGeneral(wsA, secondOp): persisted member list grew to include the new principal',
    afterAdd?.members?.some((m) => m.id === SECOND_OP),
  );

  // Idempotent re-add — no duplicate.
  await generalChannel.addToGeneral(WS_A, SECOND_OP, 'human');
  const afterReAdd = await store.getGroup(WS_A, 'global');
  check(
    'addToGeneral is idempotent — re-adding the same principal does not duplicate',
    afterReAdd?.members?.filter((m) => m.id === SECOND_OP).length === 1,
  );

  // Remove path.
  await generalChannel.removeFromGeneral(WS_A, SECOND_OP);
  const afterRemove = await store.getGroup(WS_A, 'global');
  check(
    'removeFromGeneral(wsA, secondOp): member dropped from persisted list',
    !afterRemove?.members?.some((m) => m.id === SECOND_OP),
  );

  // listChannels reads the persisted #general (owner + Nomik + any live agents)
  // — NOT the synthetic fall-through. wsB never sees it.
  const chansAGeneral = await asOperator(WS_A, OP_A, 'op-a', () => gateway.listChannels());
  const generalA = chansAGeneral.find((c) => c.id === 'global');
  check(
    'gateway.listChannels(wsA) returns the persisted #general (kind=global)',
    generalA != null && generalA.kind === 'global',
  );
  check(
    "gateway.listChannels(wsA) #general members include owner OP_A (Slack-faithful, not just caller)",
    generalA?.members?.some((m) => m.id === OP_A && m.kind === 'human'),
  );

  // ── Teardown ─────────────────────────────────────────────────────────────
  await db.close();
  await pool.shutdown?.().catch(() => {});
  await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGT_X, AGT_Y]]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  // Operator fixture users (principals cascade via fk on user delete).
  await su.query(`DELETE FROM auth.users WHERE id = ANY($1)`, [[OP_A, OP_B, SECOND_OP_SEED]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ cross-tenant channels gate FAILED: ${failures} assertion(s)`);
    process.exit(1);
  }
  console.log('\n✅ cross-tenant channels gate holds: chat metadata is workspace-scoped end-to-end (store + gateway + NATS).');
  // Explicit success exit — the gateway's pool connections / JS consumers hold
  // the event loop after the checks complete (same convention as pool-e2e).
  process.exit(0);
}

main().catch((e) => {
  console.error('runtime-cross-tenant-channels-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
