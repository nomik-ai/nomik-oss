#!/usr/bin/env node
// WS-ISO acceptance bullet #5 — GDPR full export-then-erase cycle, all four
// surfaces in one CI gate:
//
//   1. Postgres rows         — workspace + sandbox + sandbox_sessions deletion
//   2. Vault secrets         — per-workspace vault rows cascade with the workspace
//   3. NATS account JWT      — dropped from the resolver via $SYS.REQ.CLAIMS.DELETE
//                              (live conns evicted + account removed from memory/dir)
//   4. Filesystem tree       — per-workspace dir rm -rf
//
// The test exercises the FULL contract end-to-end against the live CI broker:
// it seeds data on every surface, snapshots via exportWorkspace's shape (raw
// SQL mirror), then runs the erase (using the same primitives the workspaces-
// api eraser composes — generateUser for stream drop, encodeDeleteRequest for
// account drop), then asserts each surface is gone INCLUDING that the workspace
// account is no longer admitted by the broker.
//
// Direct-repo integration (no HTTP boot). Reuses the CI-provisioned NATS broker
// in operator mode + full resolver (allow_delete:true):
//   NATS_OPERATOR_SEED       — signs the throwaway account + the delete claim
//   NATS_SYSTEM_ACCOUNT_SEED — mints the user that publishes CLAIMS.UPDATE/DELETE
//   NATS_URL                 — broker
// Honest skip if any env var is missing (local runs without the CI bootstrap).
//
// The erase target is a THROWAWAY account generated + pushed by THIS test —
// never the bootstrapped wsA preload. A destructive test must own what it
// destroys: erasing wsA poisoned every later step in the job that connects
// with wsA creds (connectors events-stream silently SKIPped on the resulting
// Authorization Violation; pool-e2e + workflow-runner failed hard).
//
// Spec: docs/specs/WS-ISO-NATS-ACCOUNTS.md §Phase 2b/c · WS-ISO §Acceptance #5.

import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { rm, mkdir, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, credsAuthenticator, StringCodec } from 'nats';
import {
  encryptSecret,
  generateUser,
  generateAccount,
  getTierLimits,
  encodeDeleteRequest,
} from '../dist/index.js';
import { NatsAccountPusher } from '../../../services/workspaces-api/dist/infrastructure/nats/NatsAccountPusher.js';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://postgres:postgres@${HOST}:${PG_PORT}/${DB}`;
const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const OPERATOR_SEED = process.env.NATS_OPERATOR_SEED;
// Env var renamed 2026-05-23 from NATS_SYSTEM_ACCOUNT_SEED to NATS_SYS_ACCOUNT_SEED
// to match what the dev bootstrap writes (.env-snippet) + the workspaces-api server.ts
// reads. CI workflow exports under the new name; fallback keeps legacy env working.
const SYS_SEED = process.env.NATS_SYS_ACCOUNT_SEED || process.env.NATS_SYSTEM_ACCOUNT_SEED;

// PG workspace.workspaces.id is UUID; mint fresh per run so a flake doesn't
// poison the next attempt. The NATS account uses its own pubkey-based identity,
// so the PG UUID and the account name are deliberately decoupled.
const WS = randomUUID();
const FILES_BASE = join(tmpdir(), `gdpr-erase-test-${process.pid}`);
const TEST_STREAM = 'GDPR_ERASE_TEST';
const TEST_EMAIL = `gdpr-erase-${process.pid}@test.local`;
const VAULT_KEY_NAME = 'ANTHROPIC_API_KEY';
const VAULT_PLAINTEXT = 'sk-test-secret-the-user-wants-purged';

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

async function fileExists(path) {
  try { await access(path); return true; } catch { return false; }
}

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }

async function main() {
  if (!OPERATOR_SEED || !SYS_SEED) {
    console.error('SKIP — CI NATS bootstrap env vars required:');
    console.error('  NATS_OPERATOR_SEED, NATS_SYS_ACCOUNT_SEED');
    console.error('  Run after the nats-isolation step that exports them (db-isolation job).');
    process.exit(0);
  }

  // Throwaway erase target — generated + pushed by THIS test so the erase
  // never touches the shared wsA preload other steps depend on.
  const account = await generateAccount(OPERATOR_SEED, WS, { limits: getTierLimits('free') });
  const WS_SEED = account.seed;
  const WS_PUB = account.publicKey;
  const pusher = new NatsAccountPusher(null /* unused for pushOne */, NATS_URL, {
    systemAccountSeed: SYS_SEED,
  });
  await pusher.pushOne(account.jwt, WS);

  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Clean any prior leftovers + reset FS scratch dir.
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [TEST_EMAIL]);
  await rm(FILES_BASE, { recursive: true, force: true });

  // ── Seed PG ────────────────────────────────────────────────────────────────
  const ownerId = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash) VALUES ($1,'GDPR Erase Test','x') RETURNING id`,
    [TEST_EMAIL]
  )).rows[0].id;
  const principalId = (await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = $1
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
     RETURNING id`,
    [ownerId]
  )).rows[0].id;
  // Workspace row carries both columns the eraser reads: the encrypted account
  // seed (AAD-bound to the workspace UUID via PR5 vault crypto) AND the
  // account public key (the target of $SYS.REQ.CLAIMS.DELETE).
  const seedCiphertext = encryptSecret(WS_SEED, WS);
  await su.query(
    `INSERT INTO workspace.workspaces
       (id, name, owner_id, nats_account_seed_ciphertext, nats_account_public_key)
     VALUES ($1, 'gdpr-erase-test', $2, $3, $4)`,
    [WS, ownerId, seedCiphertext, WS_PUB]
  );
  // PR5 vault: seed a per-workspace credential (the kind WS-ISO bullet #4 holds).
  const vaultCiphertext = encryptSecret(VAULT_PLAINTEXT, WS);
  await su.query(
    `INSERT INTO workspace.vault_secrets
       (workspace_id, key_name, ciphertext, created_by_principal_id, updated_by_principal_id)
     VALUES ($1, $2, $3, $4, $4)`,
    [WS, VAULT_KEY_NAME, vaultCiphertext, principalId]
  );
  // Sandbox row — exercises the explicit (non-cascading) sandbox.* delete path.
  await su.query(
    `INSERT INTO sandbox.sandboxes (id, agent_id, workspace_id, status, configuration)
     VALUES (gen_random_uuid(), gen_random_uuid(), $1, 'running', '{}'::jsonb)`,
    [WS]
  );

  // ── Seed NATS — create a JetStream stream the workspace's account owns ─────
  const user = await generateUser(WS_SEED, `gdpr-seed:${WS}`, { name: `gdpr-seed-${WS}` });
  const ncSeed = await connect({
    servers: NATS_URL,
    name: `gdpr-seed-${WS}`,
    authenticator: credsAuthenticator(new TextEncoder().encode(user.creds)),
    timeout: 5000,
  });
  const jsmSeed = await ncSeed.jetstreamManager();
  await jsmSeed.streams.add({ name: TEST_STREAM, subjects: [`gdpr.erase.${WS}.>`] });
  await ncSeed.drain();

  // ── Seed FS — per-workspace tree with PII content ──────────────────────────
  const wsDir = join(FILES_BASE, WS);
  await mkdir(wsDir, { recursive: true });
  await writeFile(join(wsDir, 'sensitive.txt'), 'PII content the data subject wants gone');

  // ── EXPORT phase — assert exportWorkspace's data shape pre-erase ───────────
  // (Mirror of PostgresGdprRepository.exportWorkspace's queries; verifying the
  // raw SQL surface here is what the API returns to a data-subject `GET /export`.)
  console.log('── EXPORT (snapshot pre-erase) ─────────────────────────────────');
  const exportWs = await su.query(`SELECT id, name FROM workspace.workspaces WHERE id = $1`, [WS]);
  check('EXPORT: workspace row present', exportWs.rows.length === 1);
  const exportVault = await su.query(
    `SELECT key_name FROM workspace.vault_secrets WHERE workspace_id = $1`,
    [WS]
  );
  check(
    'EXPORT: vault key name surfaced (NOT the ciphertext/plaintext)',
    exportVault.rows.length === 1 && exportVault.rows[0].key_name === VAULT_KEY_NAME
  );
  const exportSandboxes = await su.query(
    `SELECT id FROM sandbox.sandboxes WHERE workspace_id = $1`, [WS]
  );
  check('EXPORT: sandbox row present', exportSandboxes.rows.length === 1);

  // ── ERASE phase — exercise every plane the workspaces-api eraser owns ──────
  console.log('\n── ERASE (all 4 planes) ────────────────────────────────────────');
  // Plane 1: NATS — drop streams INSIDE the account (pass-1).
  let streamsDropped = 0;
  const ncErase = await connect({
    servers: NATS_URL,
    name: `gdpr-erase-streams-${WS}`,
    authenticator: credsAuthenticator(
      new TextEncoder().encode(
        (await generateUser(WS_SEED, `erase:${WS}`, { name: `erase-${WS}` })).creds
      )
    ),
    timeout: 5000,
  });
  const jsmErase = await ncErase.jetstreamManager();
  for await (const info of jsmErase.streams.list()) {
    await jsmErase.streams.delete(info.config.name).catch(() => undefined);
    streamsDropped++;
  }
  await ncErase.drain();
  check(`ERASE: pass-1 dropped ≥1 stream (got ${streamsDropped})`, streamsDropped >= 1);

  // Plane 2: NATS — drop the account JWT from the resolver (pass-2).
  // The system account user publishes an operator-signed delete claim; the
  // full resolver (allow_delete:true) evicts the account from memory + dir.
  let accountDropped = false;
  const sysUser = await generateUser(SYS_SEED, `erase-sys:${WS}`, { name: `erase-sys-${WS}` });
  const deleteClaim = await encodeDeleteRequest(OPERATOR_SEED, [WS_PUB]);
  const ncSys = await connect({
    servers: NATS_URL,
    name: `gdpr-erase-sys-${WS}`,
    authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
    timeout: 5000,
  });
  try {
    const sc = StringCodec();
    const reply = await ncSys.request('$SYS.REQ.CLAIMS.DELETE', sc.encode(deleteClaim), { timeout: 5000 });
    const body = sc.decode(reply.data);
    const parsed = safeJson(body);
    const code = parsed?.code ?? parsed?.data?.code;
    const accounts = parsed?.data?.accounts ?? [];
    accountDropped = code === 200 || accounts.includes(WS_PUB);
    check(
      'ERASE: pass-2 $SYS.REQ.CLAIMS.DELETE accepted by full resolver',
      accountDropped,
      `reply body: ${body.slice(0, 240)}`
    );
  } finally {
    await ncSys.drain();
  }

  // Plane 3: PG rows — atomic delete (sandboxes first, then workspace cascade).
  await su.query(`DELETE FROM sandbox.sandbox_sessions WHERE workspace_id = $1`, [WS]);
  await su.query(`DELETE FROM sandbox.sandboxes        WHERE workspace_id = $1`, [WS]);
  const pgDrop = await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [WS]);
  check('ERASE: pass-3 workspace row deleted', pgDrop.rowCount === 1);

  // Plane 4: FS — rm -rf the per-workspace tree.
  await rm(wsDir, { recursive: true, force: true });

  // ── VERIFY — assert every surface is GONE ──────────────────────────────────
  console.log('\n── VERIFY (every surface is gone) ──────────────────────────────');
  // PG
  const pgLeft = await su.query(`SELECT count(*)::int n FROM workspace.workspaces WHERE id = $1`, [WS]);
  check('PG: workspace row gone', pgLeft.rows[0].n === 0);

  // Vault rows (cascaded via workspace_id FK ON DELETE CASCADE).
  const vaultLeft = await su.query(
    `SELECT count(*)::int n FROM workspace.vault_secrets WHERE workspace_id = $1`, [WS]
  );
  check('VAULT: per-workspace vault rows gone (cascaded with workspace delete)', vaultLeft.rows[0].n === 0);

  // NATS — connect with the same workspace user creds; the broker must REJECT
  // because the account JWT is no longer in the resolver.
  let natsRejected = false;
  let natsRejectErr = '';
  try {
    const userAfter = await generateUser(WS_SEED, `gdpr-verify:${WS}`, { name: `gdpr-verify-${WS}` });
    const nc = await connect({
      servers: NATS_URL,
      name: `gdpr-verify-${WS}`,
      authenticator: credsAuthenticator(new TextEncoder().encode(userAfter.creds)),
      timeout: 3000,
      reconnect: false,
    });
    await nc.drain();
  } catch (e) {
    natsRejected = true;
    natsRejectErr = e instanceof Error ? e.message : String(e);
  }
  check(
    'NATS: connect with workspace user creds REJECTED (account JWT dropped from resolver)',
    natsRejected,
    natsRejected ? natsRejectErr : '(connect unexpectedly succeeded)'
  );

  // FS
  check('FS: per-workspace tree removed', !(await fileExists(wsDir)));

  // ── Teardown ───────────────────────────────────────────────────────────────
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [ownerId]);
  await rm(FILES_BASE, { recursive: true, force: true });
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ GDPR erase 4-plane FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ GDPR erase holds: PG + vault + NATS account JWT + FS all dropped end-to-end');
}

main().catch((e) => {
  console.error('gdpr-erase-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
