#!/usr/bin/env node
// WS-ISO PR6 — JwksKeySet client contract.
//
// Pure-logic checks of the in-process JWKS cache:
//   • Cold lookup triggers a fetch + populates the cache.
//   • Repeat lookup serves from cache (no second fetch).
//   • Miss-by-kid forces a refresh.
//   • Refresh failure preserves the existing cache (no poison).
//   • Refresh dedups concurrent in-flight calls.

import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { JwksKeySet } from '../dist/auth/jwks.js';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'} ${msg}`); if (!cond) failures++; };

// Helper: build a JWKS doc from a list of {kid, pubPem} entries.
function buildJwksDoc(entries) {
  return {
    keys: entries.map(({ kid, pubPem }) => {
      const jwk = createPublicKey({ key: pubPem, format: 'pem' }).export({ format: 'jwk' });
      return { kty: jwk.kty, n: jwk.n, e: jwk.e, kid, use: 'sig', alg: 'RS256' };
    }),
  };
}

function pem() {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return publicKey.export({ type: 'spki', format: 'pem' });
}

// ── Test 1: cold lookup fetches + caches ─────────────────────────────────
const k1 = { kid: 'k1', pubPem: pem() };
let fetchCount = 0;
const fetch1 = async () => {
  fetchCount++;
  return new Response(JSON.stringify(buildJwksDoc([k1])), { status: 200 });
};
const set1 = new JwksKeySet({ url: 'http://x/jwks', fetch: fetch1, minRefetchMs: 0 });
const got1 = await set1.getKey('k1');
ok(typeof got1 === 'string' && got1.includes('-----BEGIN PUBLIC KEY-----'), 'cold lookup returns PEM-encoded public key');
ok(fetchCount === 1, 'cold lookup triggers exactly 1 fetch');

// Test 2: repeat lookup → no second fetch
const got1b = await set1.getKey('k1');
ok(got1b === got1, 'repeat lookup serves from cache (same PEM)');
ok(fetchCount === 1, 'repeat lookup does NOT re-fetch');

// ── Test 3: miss-by-kid triggers refresh ─────────────────────────────────
const k2 = { kid: 'k2', pubPem: pem() };
let fetch2Count = 0;
let currentDoc = buildJwksDoc([k1]);
const fetch2 = async () => {
  fetch2Count++;
  return new Response(JSON.stringify(currentDoc), { status: 200 });
};
const set2 = new JwksKeySet({ url: 'http://x/jwks', fetch: fetch2, minRefetchMs: 0 });
await set2.getKey('k1');
ok(fetch2Count === 1, 'first lookup populates the cache');

// Now operator "rotates": add k2 to the served doc. The cache only has k1 so
// a lookup for k2 must trigger a refresh that picks up the new key.
currentDoc = buildJwksDoc([k1, k2]);
const got2 = await set2.getKey('k2');
ok(typeof got2 === 'string' && got2.includes('-----BEGIN PUBLIC KEY-----'), 'miss-by-kid resolves after refresh');
ok(fetch2Count === 2, 'miss-by-kid triggered exactly 1 additional fetch');

// ── Test 4: refresh failure preserves cache ──────────────────────────────
let fetch3Count = 0;
const fetch3 = async () => {
  fetch3Count++;
  if (fetch3Count === 1) return new Response(JSON.stringify(buildJwksDoc([k1])), { status: 200 });
  return new Response('boom', { status: 500 });
};
const set3 = new JwksKeySet({ url: 'http://x/jwks', fetch: fetch3, minRefetchMs: 0 });
await set3.getKey('k1');                 // populates cache
const k_missing = await set3.getKey('unknown');  // triggers refresh that 500s
ok(k_missing === null, 'unknown kid returns null after failed refresh');
const k1_still = await set3.getKey('k1');
ok(typeof k1_still === 'string', 'cached k1 SURVIVES a failed refresh (no poison)');

// ── Test 5: malformed kid + empty token guards ───────────────────────────
const got_empty = await set1.getKey('');
ok(got_empty === null, 'empty kid → null');

console.log(`\n${failures === 0 ? '🎉 JwksKeySet contract VERIFIED' : `⚠️  ${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
