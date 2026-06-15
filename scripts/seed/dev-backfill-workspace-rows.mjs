#!/usr/bin/env node
// FIX-1 — dev-only backfill for workspaces predating WS-ISO PR4.
//
// Reason this exists: workspaces created BEFORE PR4 phase 2a (NATS account-per-
// tenant) carry NULL in `nats_account_public_key` / `nats_account_jwt` /
// `nats_account_seed_ciphertext`. Every NATS-backed runtime read (events,
// channels, threads, board, …) then 500s with the WorkspaceNatsPool error
// "Workspace X has no NATS account on file." This script walks those rows,
// mints the missing account (same code path PostgresWorkspaceRepository.create
// uses for new workspaces), and writes the trio back.
//
// quota_tier / quota_overrides on workspace.workspaces are NOT NULL DEFAULTed by
// migration 040, so backfilling them is purely defensive — and idempotent.
//
// IDEMPOTENT: re-running is a no-op for workspaces that already have a NATS
// account. Pass --force to re-mint (DESTROYS the existing account in NATS —
// every connected user has to re-auth; only used during disaster recovery).
//
// Usage:
//   node scripts/dev-backfill-workspace-rows.mjs           # backfill only
//   node scripts/dev-backfill-workspace-rows.mjs --force   # also re-mint existing
//
// Requires NATS_OPERATOR_SEED in env (or the .env file at services/workspaces-
// api/.env via dotenv). Connects to the same DB as workspaces-api.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  generateAccount,
  encryptSecret,
  getTierLimits,
} from '../../packages/platform/dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');

// Pull NATS_OPERATOR_SEED + DB vars from workspaces-api/.env if not in process env.
function loadEnvFile(p) {
  if (!existsSync(p)) return;
  const raw = readFileSync(p, 'utf8');
  for (const line of raw.split('\n')) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    process.env[m[1]] = v;
  }
}
loadEnvFile(resolve(ROOT, 'services/workspaces-api/.env'));

const force = process.argv.includes('--force');

const operatorSeed = process.env.NATS_OPERATOR_SEED;
if (!operatorSeed) {
  console.error('NATS_OPERATOR_SEED is not set.');
  console.error('Run `./scripts/bootstrap-dev.sh` (or `node scripts/setup-nats-operator.mjs`) first.');
  process.exit(1);
}

const dbHost = process.env.POSTGRES_HOST || process.env.DB_HOST || 'localhost';
const dbPort = Number(process.env.POSTGRES_PORT || process.env.DB_PORT || 15432);
const dbName = process.env.POSTGRES_DB || process.env.DB_NAME || 'agentworkspace_auth';
const dbUser = process.env.POSTGRES_USER || process.env.DB_USER || 'agentworkspace';
const dbPass = process.env.POSTGRES_PASSWORD || process.env.DB_PASSWORD || 'postgres';

const pool = new pg.Pool({
  host: dbHost,
  port: dbPort,
  database: dbName,
  user: dbUser,
  password: dbPass,
});

async function main() {
  // Defensive: every row should already have NOT NULL DEFAULT 'free' / '{}' from
  // migration 040, but pre-040 rows that survived a migration gap won't. Cheap UPDATE.
  await pool.query(
    `UPDATE workspace.workspaces
        SET quota_tier      = COALESCE(quota_tier, 'free'),
            quota_overrides = COALESCE(quota_overrides, '{}'::jsonb)
        WHERE quota_tier IS NULL OR quota_overrides IS NULL`
  );

  const filter = force
    ? `WHERE is_archived = false`
    : `WHERE is_archived = false AND nats_account_seed_ciphertext IS NULL`;
  const r = await pool.query(
    `SELECT id, name FROM workspace.workspaces ${filter} ORDER BY created_at`
  );

  if (r.rowCount === 0) {
    console.log('✅ no workspaces need backfill');
    await pool.end();
    return;
  }

  console.log(`backfilling ${r.rowCount} workspace(s)…`);
  let ok = 0;
  let failed = 0;
  for (const row of r.rows) {
    try {
      const account = await generateAccount(operatorSeed, row.id, {
        limits: getTierLimits('free'),
      });
      const seedCiphertext = encryptSecret(account.seed, row.id);
      await pool.query(
        `UPDATE workspace.workspaces
            SET nats_account_public_key      = $1,
                nats_account_jwt             = $2,
                nats_account_seed_ciphertext = $3
            WHERE id = $4`,
        [account.publicKey, account.jwt, seedCiphertext, row.id]
      );
      console.log(`  ✓ ${row.id}  ${row.name}  (${account.publicKey})`);
      ok++;
    } catch (e) {
      console.error(`  ✗ ${row.id}  ${row.name}  — ${e?.message || e}`);
      failed++;
    }
  }
  console.log(`done — ${ok} backfilled, ${failed} failed`);
  await pool.end();
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
