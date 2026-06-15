#!/usr/bin/env node
// BROWSER-CONTROL PR6 / CONNECTOR-PRINCIPAL-BINDING F2a — one-time backfill.
//
// Re-encrypts PRINCIPAL-scoped (personal) connector credentials from the legacy
// workspace-id AAD to the tightened (ws, binding, principal) AAD. Workspace-scoped rows
// are intentionally LEFT on the workspace AAD (no principal to bind; they're read by
// infra paths — runtime-api LLM keys — that stay on the workspace AAD).
//
// SAFE to run repeatedly:
//   • a row already on the tightened AAD decrypts under it → detected + skipped.
//   • the app reads via decryptSecretMulti([tight, legacy]) — so readers keep working
//     before, during, and after this runs (zero-downtime migration).
//
// Dry-run by default; pass --apply to write. vault_secrets is FORCE-RLS, so this needs
// a SUPERUSER/owner connection (same as migrations) + the master key.
//
//   MIGRATION_DATABASE_URL=... PLATFORM_VAULT_KEY=... node scripts/backfill-connector-aad.mjs [--apply]

import pg from 'pg';
import { encryptSecret, decryptSecret } from '@nomik/platform';

// ⚠️ MUST stay in sync with connectorVaultAad() in
//    src/modules/connectors/vaultAad.ts — same format, or rows become undecryptable.
function connectorVaultAad({ workspaceId, bindingId, boundPrincipalId }) {
  if (!boundPrincipalId) return workspaceId;
  return `v2:${workspaceId}:${bindingId}:${boundPrincipalId}`;
}

const APPLY = process.argv.includes('--apply');
const url = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('FATAL: set MIGRATION_DATABASE_URL (or SUPERUSER_/DATABASE_URL) — vault_secrets is FORCE-RLS, needs an owner/superuser connection.');
  process.exit(1);
}
if (!process.env.PLATFORM_VAULT_KEY) {
  console.error('FATAL: PLATFORM_VAULT_KEY required (the master key the rows were encrypted under).');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url });
const stats = { scanned: 0, alreadyTight: 0, migrated: 0, failed: 0 };

try {
  const { rows } = await pool.query(`
    SELECT vs.workspace_id, vs.key_name, vs.ciphertext,
           cb.id AS binding_id, cb.bound_principal_id
      FROM workspace.vault_secrets vs
      JOIN workspace.connector_binding cb ON cb.id = vs.binding_id
     WHERE vs.key_name LIKE 'connector:%'
       AND cb.bound_principal_id IS NOT NULL
  `);

  for (const r of rows) {
    stats.scanned++;
    const workspaceId = r.workspace_id;
    const bindingId = r.binding_id;
    const boundPrincipalId = r.bound_principal_id;
    const tightAad = connectorVaultAad({ workspaceId, bindingId, boundPrincipalId });
    const wire = typeof r.ciphertext === 'string' ? r.ciphertext : r.ciphertext.toString('utf8');

    // Already tightened? (decrypts under the new AAD) → idempotent skip.
    try { decryptSecret(wire, tightAad); stats.alreadyTight++; continue; } catch { /* not yet migrated */ }

    // Decrypt under the legacy workspace AAD, re-encrypt under the tightened AAD.
    let plaintext;
    try {
      plaintext = decryptSecret(wire, workspaceId);
    } catch (e) {
      stats.failed++;
      console.error(`  ✗ ${r.key_name}: neither tight nor legacy AAD decrypts — ${e.message}`);
      continue;
    }
    const next = encryptSecret(plaintext, tightAad);
    if (APPLY) {
      await pool.query(
        `UPDATE workspace.vault_secrets SET ciphertext = $3, updated_at = now()
           WHERE workspace_id = $1 AND key_name = $2`,
        [workspaceId, r.key_name, next],
      );
    }
    stats.migrated++;
    console.log(`  ${APPLY ? '✓ migrated' : '• would migrate'} ${r.key_name} (binding ${bindingId}, principal ${boundPrincipalId})`);
  }

  console.log(
    `\n${APPLY ? 'APPLIED' : 'DRY-RUN'} — scanned ${stats.scanned} principal-scoped rows · ` +
    `migrated ${stats.migrated} · already-tight ${stats.alreadyTight} · failed ${stats.failed}`,
  );
  if (!APPLY && stats.migrated > 0) console.log('Re-run with --apply to write the changes.');
  process.exit(stats.failed > 0 ? 1 : 0);
} finally {
  await pool.end();
}
