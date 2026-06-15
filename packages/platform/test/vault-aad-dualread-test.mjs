#!/usr/bin/env node
// BROWSER-CONTROL PR6 / CONNECTOR-PRINCIPAL-BINDING F2a — dual-read AAD migration.
//
// decryptSecretMulti tries AAD candidates in order, returning the first that
// authenticates — so the connector-credential AAD tightening migrates with ZERO
// downtime: a caller passes [tightenedAad, legacyAad] and BOTH already-re-encrypted
// (post-backfill) and not-yet-migrated rows decrypt, while a wrong AAD still fails
// closed (a copied row bound to another binding/principal/tenant cannot decrypt).
//
// Usage: node packages/platform/test/vault-aad-dualread-test.mjs

import { encryptSecret, decryptSecret, decryptSecretMulti } from '@nomik/platform';

const WS = '11111111-1111-1111-1111-111111111111';
const LEGACY_AAD = WS;                                   // workspace-scoped / pre-migration
const TIGHT_AAD = `v2:${WS}:binding-abc:principal-xyz`;  // (ws, binding, principal)
const OTHER_AAD = `v2:${WS}:binding-OTHER:principal-xyz`;
const SECRET = 'sk-personal-oauth-token-do-not-leak';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`); failures++; }
}

// 1) A row re-encrypted under the NEW tightened AAD decrypts via the multi-read.
const tightCt = encryptSecret(SECRET, TIGHT_AAD);
check('tightened-AAD ciphertext decrypts via [tight, legacy]', decryptSecretMulti(tightCt, [TIGHT_AAD, LEGACY_AAD]) === SECRET);

// 2) A legacy row (not yet backfilled) still decrypts via the legacy fallback.
const legacyCt = encryptSecret(SECRET, LEGACY_AAD);
check('legacy-AAD ciphertext decrypts via fallback in [tight, legacy]', decryptSecretMulti(legacyCt, [TIGHT_AAD, LEGACY_AAD]) === SECRET);

// 3) Fail-closed: NO candidate verifies → throws (row copied to another binding).
let closed = false;
try { decryptSecretMulti(tightCt, [OTHER_AAD, 'ws-OTHER']); } catch { closed = true; }
check('no-candidate-verifies throws (cross-binding/tenant copy fails closed)', closed);

// 4) Single-candidate multi-read == decryptSecret (the workspace-scoped path).
check('single-candidate multi-read equals decryptSecret', decryptSecretMulti(legacyCt, [LEGACY_AAD]) === decryptSecret(legacyCt, LEGACY_AAD));

// 5) Tightened ciphertext does NOT decrypt under the bare legacy AAD (proves the
//    tightening is real — principal binding actually changes the auth tag).
let tightNotLegacy = false;
try { decryptSecret(tightCt, LEGACY_AAD); } catch { tightNotLegacy = true; }
check('tightened ciphertext is NOT decryptable under the legacy workspace AAD', tightNotLegacy);

// 6) Empty candidate list throws (guard).
let guarded = false;
try { decryptSecretMulti(legacyCt, []); } catch { guarded = true; }
check('empty AAD-candidate list throws', guarded);

if (failures > 0) {
  console.error(`\n❌ Vault dual-read AAD FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log('\n✅ Vault dual-read AAD holds: tightened + legacy both decrypt; wrong AAD fails closed');
