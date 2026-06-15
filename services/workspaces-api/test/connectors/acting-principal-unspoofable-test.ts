#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §15 — test:connector-acting-principal-unspoofable (the P0).
//
// Proves the security keystone (§7.3 / D-CPB-18): actingPrincipalId is derived ONLY
// from a server-trusted source. A prompt-injected / compromised agent CANNOT make the
// resolver return a victim's principal — not via query/body, not via an unsigned or
// foreign-signed or replayed assertion. The ONLY thing honored is a runtime-api-signed
// X-Waker-Assertion bound to THIS workspace + THIS agent.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connector-acting-principal-unspoofable

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

// A throwaway RS256 keypair for the S2S signer; set the public key in env BEFORE the
// modules that verify against it run (loadPublicKey reads env at call time).
const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
process.env.SERVICE_S2S_PUBLIC_KEY = publicKey;

import { mintServiceToken } from '@nomik/platform';
import { resolveActingPrincipal, type ActingPrincipalReq } from '../../src/modules/connectors/ConnectorsController';

const WS = 'wssssss0-0000-0000-0000-000000000000';
const OTHER_WS = 'wssssss9-0000-0000-0000-000000000099';
const AGENT = 'agent000-0000-0000-0000-0000000000a1';
const OTHER_AGENT = 'agent999-0000-0000-0000-0000000000a9';
const ALICE = 'aaaaaaaa-0000-0000-0000-000000000001';
const VICTIM = 'vvvvvvvv-0000-0000-0000-0000000000ff';

function wakerAssertion(claims: Record<string, unknown>, caller = 'runtime-api'): string {
  return mintServiceToken(caller, undefined, { privateKey, claims });
}
function agentReq(headers: Record<string, string | undefined> = {}, ctxWs = WS): ActingPrincipalReq {
  return { principal: { type: 'agent', id: AGENT }, headers, ctx: { workspaceId: ctxWs } };
}

test('human acts as themselves', async () => {
  const r = await resolveActingPrincipal({ principal: { type: 'human', id: ALICE }, headers: {}, ctx: { workspaceId: WS } });
  assert.equal(r, ALICE);
});

test('agent with NO assertion ⇒ null (fail-closed)', async () => {
  assert.equal(await resolveActingPrincipal(agentReq()), null);
});

test('🔴 agent CANNOT spoof via an unsigned/garbage assertion', async () => {
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': 'not.a.jwt' })), null);
  // even a well-formed JWT signed by some OTHER key must fail (we only trust SERVICE_S2S_PUBLIC_KEY)
  const { privateKey: evilKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const forged = mintServiceToken('runtime-api', undefined, {
    privateKey: evilKey,
    claims: { actingPrincipalId: VICTIM, workspaceId: WS, agentPrincipalId: AGENT },
  });
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': forged })), null);
});

test('🔴 a valid assertion from the WRONG caller is rejected', async () => {
  const t = wakerAssertion({ actingPrincipalId: ALICE, workspaceId: WS, agentPrincipalId: AGENT }, 'agents-api');
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': t })), null);
});

test('🔴 cross-tenant replay rejected (assertion for OTHER_WS used in WS)', async () => {
  const t = wakerAssertion({ actingPrincipalId: ALICE, workspaceId: OTHER_WS, agentPrincipalId: AGENT });
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': t }, WS)), null);
});

test('🔴 cross-agent replay rejected (assertion minted for OTHER_AGENT)', async () => {
  const t = wakerAssertion({ actingPrincipalId: ALICE, workspaceId: WS, agentPrincipalId: OTHER_AGENT });
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': t })), null);
});

test('✅ a valid runtime-signed, workspace+agent-bound assertion is honored', async () => {
  const t = wakerAssertion({ actingPrincipalId: ALICE, workspaceId: WS, agentPrincipalId: AGENT });
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': t })), ALICE);
});

test('🔴 a non-string actingPrincipalId claim is rejected', async () => {
  const t = wakerAssertion({ actingPrincipalId: 123, workspaceId: WS, agentPrincipalId: AGENT });
  assert.equal(await resolveActingPrincipal(agentReq({ 'x-waker-assertion': t })), null);
});
