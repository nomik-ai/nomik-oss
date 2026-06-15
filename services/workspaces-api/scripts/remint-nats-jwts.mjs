#!/usr/bin/env node
// One-shot re-mint of every workspace's NATS account JWT.
//
// When the per-tier limits in `packages/platform/src/nats-accounts/limits.ts`
// change, existing workspaces' account JWTs (signed at workspace-create) still
// carry the OLD limits. The broker enforces whatever's in the resolver — so
// raising free.conn 30→100 in code does nothing until each workspace's stored
// JWT is re-signed with the new limits and pushed to the broker.
//
// What this script does — for every non-archived workspace:
//   1. Reads its current plan tier from billing.subscription (falls back to
//      'free' when no row exists — same default workspace-create uses).
//   2. Decrypts the stored account NKey seed (AAD = workspace id).
//   3. Re-encodes the account JWT using the SAME account keypair (opts.
//      accountSeed) so the pubkey + every existing user JWT it signed stay
//      valid — only the limits change.
//   4. UPDATEs workspace.workspaces.nats_account_jwt.
//   5. Pushes the new JWT to the broker via $SYS.REQ.CLAIMS.UPDATE (same
//      path NatsAccountPusher uses at workspace-create + boot backfill).
//
// Idempotent. Safe to re-run. Requires NATS_OPERATOR_SEED + NATS_SYS_ACCOUNT_
// SEED in env (or services/workspaces-api/.env). Without the SYS seed the
// PG side still updates and workspaces-api's next-restart backfill picks up
// the push — but live push is what makes the new caps take effect without
// a service restart.
//
// Usage: node services/workspaces-api/scripts/remint-nats-jwts.mjs
//
// Lives inside services/workspaces-api/scripts/ because it needs `nats` +
// `pg` from this workspace's node_modules — pnpm doesn't hoist runtime deps
// to the repo root, so a top-level scripts/ location fails ESM resolution.

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { connect, credsAuthenticator, StringCodec } from 'nats';
import {
  generateAccount,
  generateUser,
  systemClaimsUserPermissions,
  decryptSecret,
  getTierLimits,
} from '../../../packages/platform/dist/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
// services/workspaces-api/scripts/ → services/workspaces-api/
const WS_API_DIR = resolve(HERE, '..');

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
loadEnvFile(resolve(WS_API_DIR, '.env'));

const operatorSeed = process.env.NATS_OPERATOR_SEED;
if (!operatorSeed) {
  console.error('NATS_OPERATOR_SEED is not set.');
  console.error('Run `./scripts/dev/bootstrap-dev.sh` first.');
  process.exit(1);
}
const sysSeed = process.env.NATS_SYS_ACCOUNT_SEED;
const natsUrl = process.env.NATS_URL || 'nats://localhost:4222';

// Cross-tenant enumeration requires the SUPERUSER role — under D50 the app
// role is NOSUPERUSER+NOBYPASSRLS, so a no-context query against
// workspace.workspaces returns 0 rows. Mirrors NatsAccountPusher.backfill-
// FromDatabase which uses the same superuser conn for the same reason.
const superuserUrl = process.env.SUPERUSER_DATABASE_URL;
if (!superuserUrl) {
  console.error('SUPERUSER_DATABASE_URL is not set — required for cross-tenant enumeration under D50.');
  console.error('Check services/workspaces-api/.env.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: superuserUrl });

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

async function main() {
  // LEFT JOIN billing.subscription — workspaces without a subscription row
  // (most of them today; the Stripe flow only inserts on first checkout) get
  // null and fall through to 'free' in getTierLimits. is_archived skipped
  // because eraser already dropped their accounts from NATS.
  const r = await pool.query(
    `SELECT w.id,
            w.name,
            w.nats_account_seed_ciphertext,
            w.nats_account_public_key,
            s.plan_id
       FROM workspace.workspaces w
       LEFT JOIN billing.subscription s ON s.workspace_id = w.id
      WHERE w.is_archived = false
        AND w.nats_account_seed_ciphertext IS NOT NULL
      ORDER BY w.created_at`
  );

  if (r.rowCount === 0) {
    console.log('no workspaces to re-mint');
    await pool.end();
    return;
  }
  console.log(`re-minting ${r.rowCount} workspace JWT(s)…`);

  // Single SYS connection for the whole pass — opening per-row would multiply
  // wall time by N. Mirrors NatsAccountPusher.backfillFromDatabase.
  let nc;
  let sc;
  if (sysSeed) {
    // Least-privilege (AUDIT-3): this ops user only pushes JWTs via $SYS.REQ.CLAIMS.UPDATE.
    const sysUser = await generateUser(sysSeed, 'remint:script', { name: 'remint-script', permissions: systemClaimsUserPermissions() });
    nc = await connect({
      servers: natsUrl,
      name: 'remint-workspace-nats-jwts',
      authenticator: credsAuthenticator(new TextEncoder().encode(sysUser.creds)),
      timeout: 5000,
    });
    sc = StringCodec();
  } else {
    console.warn('NATS_SYS_ACCOUNT_SEED unset — PG only, restart workspaces-api to push to broker');
  }

  let pushed = 0;
  let pgOnly = 0;
  let failed = 0;
  try {
    for (const row of r.rows) {
      const tier = row.plan_id || 'free';
      try {
        const accountSeed = decryptSecret(row.nats_account_seed_ciphertext, row.id);
        const account = await generateAccount(operatorSeed, row.id, {
          limits: getTierLimits(tier),
          accountSeed,
        });
        // Sanity: the re-mint must yield the SAME pubkey — otherwise we'd
        // orphan every user JWT signed by the original account seed.
        if (account.publicKey !== row.nats_account_public_key) {
          throw new Error(
            `pubkey drift: stored=${row.nats_account_public_key} reissued=${account.publicKey}`
          );
        }
        await pool.query(
          `UPDATE workspace.workspaces SET nats_account_jwt = $1 WHERE id = $2`,
          [account.jwt, row.id]
        );

        if (nc && sc) {
          const reply = await nc.request('$SYS.REQ.CLAIMS.UPDATE', sc.encode(account.jwt), {
            timeout: 5000,
          });
          const body = sc.decode(reply.data);
          const parsed = safeJson(body);
          const code = parsed?.code ?? parsed?.data?.code;
          if (code !== 200) {
            throw new Error(`broker rejected push: ${body.slice(0, 300)}`);
          }
          console.log(`  ✓ ${row.id}  ${row.name}  tier=${tier}  pushed`);
          pushed++;
        } else {
          console.log(`  ✓ ${row.id}  ${row.name}  tier=${tier}  pg-only`);
          pgOnly++;
        }
      } catch (e) {
        console.error(`  ✗ ${row.id}  ${row.name}  — ${e?.message || e}`);
        failed++;
      }
    }
  } finally {
    if (nc) await nc.drain().catch(() => undefined);
  }

  console.log(`done — ${pushed} pushed, ${pgOnly} pg-only, ${failed} failed`);
  await pool.end();
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
