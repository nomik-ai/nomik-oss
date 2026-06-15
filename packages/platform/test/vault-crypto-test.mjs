#!/usr/bin/env node
// WS-ISO acceptance bullet #4 (partial) — `No plaintext provider key on disk/
// in a container; vault values encrypted at rest`. PR5 ships AES-256-GCM with
// workspaceId as AAD (defense-in-depth on top of FORCEd RLS). This test proves
// the crypto contract end-to-end:
//   1. Ciphertext is not the plaintext (encryption actually happened).
//   2. Ciphertext is randomized (two encryptions of the same plaintext differ).
//   3. Decrypting with the SAME workspaceId recovers the plaintext (round-trip).
//   4. Decrypting with a DIFFERENT workspaceId THROWS (AAD binding: cross-tenant
//      row-copy attack fails closed, not silently with garbage).
//
// Usage: pnpm --filter @nomik/platform run test:vault-crypto

import { encryptSecret, decryptSecret } from '@nomik/platform';

const WS_A = '11111111-1111-1111-1111-111111111111';
const WS_B = '22222222-2222-2222-2222-222222222222';
const SECRET = 'sk-live-very-secret-stripe-key-do-not-leak';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

const ct1 = encryptSecret(SECRET, WS_A);
const ct2 = encryptSecret(SECRET, WS_A);

check('ciphertext is not the plaintext (encryption happened)', !ct1.includes(SECRET) && ct1 !== SECRET);
check('two encryptions of the same plaintext differ (IV randomized)', ct1 !== ct2);
check('decrypt with same workspace AAD recovers the plaintext (round-trip)', decryptSecret(ct1, WS_A) === SECRET);

let aadBound = false;
try {
  decryptSecret(ct1, WS_B);
} catch {
  aadBound = true;
}
check('decrypt with cross-tenant AAD throws (AAD binding: closed on tag mismatch)', aadBound);

if (failures > 0) {
  console.error(`\n❌ Vault crypto FAILED: ${failures} assertion(s) did not hold`);
  process.exit(1);
}
console.log('\n✅ Vault crypto holds: AES-256-GCM round-trip + AAD binding enforced');
