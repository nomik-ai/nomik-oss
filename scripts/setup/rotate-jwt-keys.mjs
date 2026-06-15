#!/usr/bin/env node
// Rotate the RS256 JWT signing key (G-SM-22, docs/specs/SESSION-MANAGEMENT.md §6.5).
//
// JWKS lifecycle (migration 005): exactly one `active` key signs; `previous`
// keeps VERIFYING already-issued tokens during the overlap; `retired` drops off
// the JWKS endpoint. Verifiers pick the key by the token's `kid` header, so
// rotation is zero-downtime as long as the rotated-out key stays `previous`
// until every token it signed has expired (≥ the access TTL, 30m).
//
// This script, in ONE transaction:
//   1. retire the current `previous` (its tokens have long expired)
//   2. demote the current `active` → `previous`
//   3. insert a fresh `active` keypair (private PEM encrypted via the platform vault)
//
// Run (dry-run prints the plan; nothing changes without --yes):
//   node --env-file=services/accounts-api/.env scripts/rotate-jwt-keys.mjs
//   node --env-file=services/accounts-api/.env scripts/rotate-jwt-keys.mjs --yes
//
// DB: defaults to the bootstrap superuser (writes to auth.jwt_keys); override
// with JWT_KEYS_DATABASE_URL. Requires PLATFORM_VAULT_KEY (same key accounts-api
// uses) so the new private PEM is readable by the running service.

import crypto from 'node:crypto';
import pg from 'pg';
// Import straight from the built vault dist — @nomik/platform isn't symlinked
// into the root scripts/ dir (pnpm resolves workspace deps per-package). Uses
// the SAME encryptSecret the service decrypts with, so no format drift.
import { encryptSecret } from '../../packages/platform/dist/vault/index.js';

const APPLY = process.argv.includes('--yes');
const DB_URL =
  process.env.JWT_KEYS_DATABASE_URL ||
  process.env.MIGRATION_DATABASE_URL ||
  'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

function generateKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  // kid = first 16 hex of sha256(publicPem) — matches JwtTokenService's scheme so
  // a token's `kid` header resolves against the JWKS endpoint.
  const kid = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
  return { publicKey, privateKey, kid };
}

async function main() {
  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  try {
    const cur = await client.query(
      `SELECT kid, status FROM auth.jwt_keys WHERE status IN ('active','previous') ORDER BY status`,
    );
    const active = cur.rows.find((r) => r.status === 'active');
    const previous = cur.rows.find((r) => r.status === 'previous');
    const { publicKey, privateKey, kid } = generateKeypair();

    console.log('— JWT key rotation plan —');
    console.log(`  retire previous : ${previous ? previous.kid : '(none)'}`);
    console.log(`  active→previous : ${active ? active.kid : '(none — first key)'}`);
    console.log(`  new active      : ${kid}`);

    if (!APPLY) {
      console.log('\nDRY RUN — re-run with --yes to apply. Nothing changed.');
      return;
    }

    const ciphertext = encryptSecret(privateKey, kid);
    await client.query('BEGIN');
    await client.query(`UPDATE auth.jwt_keys SET status='retired', retired_at=NOW() WHERE status='previous'`);
    await client.query(`UPDATE auth.jwt_keys SET status='previous' WHERE status='active'`);
    await client.query(
      `INSERT INTO auth.jwt_keys (kid, algorithm, public_key, private_key_ciphertext, status, rotated_in_at)
       VALUES ($1, 'RS256', $2, $3, 'active', NOW())`,
      [kid, publicKey, ciphertext],
    );
    await client.query('COMMIT');
    console.log(`\n✅ Rotated. New active kid=${kid}. The prior key is now 'previous' (still verifies`);
    console.log('   tokens it signed until they expire). Services pick it up after the signer-cache TTL (5m).');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('❌ JWT key rotation failed:', err.message);
  process.exit(1);
});
