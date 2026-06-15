#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §7.3 — WakerAssertionMinter unit test.
//
// Closes the gap an adversarial review caught: nothing exercised the minter's claim shape. This pins
// the contract: the token the minter produces VERIFIES against the same verifyServiceToken the
// workspaces-api receive side uses, and carries exactly {actingPrincipalId, workspaceId,
// agentPrincipalId}; agentPrincipalId from the SECURITY DEFINER agent lookup. Unmintable cases (no
// agent principal, empty waker) ⇒ undefined.
//
// NOTE — the original header claimed actingPrincipalId is the `from` verbatim "with NO user_id hop".
// That assumption was WRONG and made personal connectors inert: the messaging layer addresses humans
// by auth.users.id, but bound_principal_id is an identity.principals.id, so the minter MUST resolve
// user_id→principal_id. The cases here use a fakeDb whose human lookup misses (id used verbatim — the
// already-a-principal path); the canonicalization itself is pinned in
// waker-assertion-principal-canonicalization-test.ts.
//
// Run: tsx --test test/waker-assertion-minter-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { verifyServiceToken, type Database } from '@nomik/platform';
import { WakerAssertionMinter } from '../src/infrastructure/auth/WakerAssertionMinter';

// Throwaway S2S keypair. The platform key-loaders read env LAZILY (at mint/verify call time, inside
// the test bodies below), so setting it here — after the hoisted imports — is in time.
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.SERVICE_S2S_PRIVATE_KEY = privateKey;
process.env.SERVICE_S2S_PUBLIC_KEY = publicKey;

const WS = 'wssssss0-0000-0000-0000-000000000000';
const ALICE_PRINCIPAL = 'aaaaaaaa-0000-0000-0000-000000000001'; // a human identity.principals.id (the `from`)
const AGENT_ID = 'agentid0-0000-0000-0000-0000000000a1';
const AGENT_PRINCIPAL = 'agentpr0-0000-0000-0000-0000000000a1';

// Minimal Database stub — only `.query` is used (resolveAgentPrincipalId). `rows` shaped to the
// `identity.get_agent_principal_by_agent_id` SELECT. `withPrincipal` toggles the resolvable case.
function fakeDb(withPrincipal: boolean) {
  return {
    query: async () => ({ rows: withPrincipal ? [{ principal_id: AGENT_PRINCIPAL }] : [] }),
  } as unknown as Database;
}

test('mints a token that VERIFIES (caller runtime-api) with exactly the 3 expected claims', async () => {
  const minter = new WakerAssertionMinter(fakeDb(true));
  const token = await minter.mint(ALICE_PRINCIPAL, AGENT_ID, WS);
  assert.ok(token, 'expected a token');
  const verified = await verifyServiceToken(token, { expectedCaller: 'runtime-api' });
  assert.ok(verified, 'token must verify as runtime-api-signed');
  // fakeDb returns no `id` for the human lookup ⇒ getHumanPrincipalByUserId misses ⇒ id used verbatim
  // (the "already a principal id" path, e.g. the S2S approval wake). The user_id→principal_id
  // canonicalization (lookup HITS — the dominant DM/channel path) is covered by
  // waker-assertion-principal-canonicalization-test.ts.
  assert.equal(verified.claims.actingPrincipalId, ALICE_PRINCIPAL);
  assert.equal(verified.claims.workspaceId, WS);
  assert.equal(verified.claims.agentPrincipalId, AGENT_PRINCIPAL); // from the agent SECURITY DEFINER lookup
});

test('🔴 a token minted by runtime-api is NOT accepted as another caller (binding holds)', async () => {
  const minter = new WakerAssertionMinter(fakeDb(true));
  const token = await minter.mint(ALICE_PRINCIPAL, AGENT_ID, WS);
  assert.equal(await verifyServiceToken(token, { expectedCaller: 'agents-api' }), null);
});

test('no resolvable agent principal ⇒ undefined (fail-closed, personal bindings unreachable)', async () => {
  const minter = new WakerAssertionMinter(fakeDb(false));
  assert.equal(await minter.mint(ALICE_PRINCIPAL, AGENT_ID, WS), undefined);
});

test('empty acting principal ⇒ undefined (no DB hit, fail-closed)', async () => {
  const minter = new WakerAssertionMinter(fakeDb(true));
  assert.equal(await minter.mint('', AGENT_ID, WS), undefined);
});
