#!/usr/bin/env node
// Phase D — capability projection contract (IDENTITY-UNIFICATION.md §4 P-D).
//
// Round-trips the agent capability set through:
//   mintAgentJwt({capabilities}) → verifyJwt → AuthedRequest.agent.capabilities
// and asserts the can() function returns true ONLY for primitives in the set.
//
// Pure — no DB, no HTTP. Generates an ephemeral RSA keypair for the mint/verify
// hop; can() is invoked directly with a synthesized Principal so the agent
// branch (no DB lookup) is the only path exercised.
//
// Run: node --test test/identity-capabilities-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  mintAgentJwt,
  verifyJwt,
  can,
  listCapabilitiesForActor,
  listPrimitivesForActor,
} from '@nomik/platform';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL_ID = '22222222-2222-4222-8222-222222222222';

test('mintAgentJwt + verifyJwt: capabilities round-trip through the token', async () => {
  const token = mintAgentJwt({
    agentPrincipalId: PRINCIPAL_ID,
    agentDisplayName: 'Test Agent',
    workspaceId: WORKSPACE,
    privatePem: privateKey,
    kid: 'test-kid',
    capabilities: ['knowledge.search', 'knowledge.write'],
  });
  const claims = await verifyJwt(token, { publicKey });
  assert.ok(claims, 'verify must succeed');
  assert.equal(claims.principalType, 'agent');
  assert.equal(claims.principalId, PRINCIPAL_ID);
  assert.deepEqual(claims.capabilities, ['knowledge.search', 'knowledge.write']);
});

test('mintAgentJwt: empty/omitted capabilities → claim is absent (safe default)', async () => {
  const token = mintAgentJwt({
    agentPrincipalId: PRINCIPAL_ID,
    agentDisplayName: 'Test Agent',
    workspaceId: WORKSPACE,
    privatePem: privateKey,
    kid: 'test-kid',
  });
  const claims = await verifyJwt(token, { publicKey });
  assert.ok(claims);
  assert.equal(claims.capabilities, undefined);
});

test('mintAgentJwt: garbage capabilities are ignored by verifyJwt (defensive)', async () => {
  // Sign a payload with a non-string-array capabilities field — verifyJwt
  // should drop it (string-array shape only, safe default = no caps).
  const jwt = (await import('jsonwebtoken')).default;
  const bad = jwt.sign(
    {
      principalType: 'agent',
      principalId: PRINCIPAL_ID,
      workspaceId: WORKSPACE,
      displayName: 'Test',
      isActive: true,
      sessionId: 'sess-x',
      capabilities: ['valid', 42, null, { not: 'a string' }],
    },
    privateKey,
    { algorithm: 'RS256', keyid: 'test-kid', issuer: 'agentworkspace-auth', audience: 'agentworkspace-users', expiresIn: '5m' }
  );
  const claims = await verifyJwt(bad, { publicKey });
  assert.ok(claims, 'verify itself should still succeed — bad caps are dropped, not rejected');
  assert.equal(claims.capabilities, undefined, 'non-string-array capabilities must be dropped');
});

// ── can() with capability projection ─────────────────────────────────────────

test('can(): agent with capability → true', async () => {
  const principal = {
    id: PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE,
    capabilities: ['knowledge.search', 'knowledge.write'],
  };
  // db is null — agent branch never queries the DB (only humans do).
  const allowed = await can(null, principal, 'knowledge.search', { workspaceId: WORKSPACE });
  assert.equal(allowed, true);
});

test('can(): agent without capability → false (capability_missing emission point)', async () => {
  const principal = {
    id: PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE,
    capabilities: ['knowledge.search'],
  };
  const allowed = await can(null, principal, 'knowledge.promote', { workspaceId: WORKSPACE });
  assert.equal(allowed, false);
});

test('can(): agent with empty/missing capabilities → all positive checks false', async () => {
  const noCap = { id: PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: [] };
  const undef = { id: PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE };
  assert.equal(await can(null, noCap, 'knowledge.search', { workspaceId: WORKSPACE }), false);
  assert.equal(await can(null, undef, 'knowledge.search', { workspaceId: WORKSPACE }), false);
});

test('can(): humanOnly primitive denies agents regardless of capability presence', async () => {
  // workspace.delete is humanOnly. Even if (somehow) an agent JWT carried it,
  // can() denies via the humanOnly floor before looking at capabilities.
  const principal = {
    id: PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE,
    capabilities: ['workspace.delete'], // forged
  };
  const allowed = await can(null, principal, 'workspace.delete', { workspaceId: WORKSPACE });
  assert.equal(allowed, false);
});

test('can(): workspace mismatch denies agent even with capability', async () => {
  const principal = {
    id: PRINCIPAL_ID, type: 'agent', workspaceId: 'a-different-workspace',
    capabilities: ['knowledge.search'],
  };
  const allowed = await can(null, principal, 'knowledge.search', { workspaceId: WORKSPACE });
  assert.equal(allowed, false);
});

// ── listCapabilitiesForActor (the derive function used by AgentJwtMinter) ────

test('listCapabilitiesForActor: agent set excludes humanOnly + actor-restricted', () => {
  // ORACLE-UNIFICATION P2 renamed the generic-agent actor 'agent' → 'specialist'
  // (this is what AgentJwtMinter passes for kind='specialist').
  const caps = listCapabilitiesForActor('specialist');
  // PRIMITIVES knowledge.search has actors: ['human', 'oracle', 'specialist'] → included
  assert.ok(caps.includes('knowledge.search'), 'agent must have knowledge.search');
  assert.ok(caps.includes('knowledge.write'), 'agent must have knowledge.write');
  // PRIMITIVES knowledge.promote has actors: ['human', 'oracle'] (no specialist) → excluded
  assert.ok(!caps.includes('knowledge.promote'), 'agent must NOT have knowledge.promote');
  // humanOnly primitives never included
  assert.ok(!caps.includes('workspace.delete'), 'humanOnly excluded');
  assert.ok(!caps.includes('billing.manage'), 'humanOnly excluded');
  assert.ok(!caps.includes('credential.grant'), 'humanOnly excluded');
});

test('listCapabilitiesForActor: oracle set is broader than agent for oracle-accessible primitives', () => {
  const oracle = listCapabilitiesForActor('oracle');
  // Nomik gets knowledge.promote (it has actors: ['human', 'oracle'])
  assert.ok(oracle.includes('knowledge.promote'), 'oracle must have knowledge.promote');
  // Nomik still cannot have humanOnly primitives
  assert.ok(!oracle.includes('workspace.delete'));
  assert.ok(!oracle.includes('billing.manage'));
});

test('listCapabilitiesForActor: stricter than listPrimitivesForActor (filters humanOnly + requires explicit actors)', () => {
  // The catalog has primitives without an `actors` field (default = any actor)
  // — listPrimitivesForActor accepts those, listCapabilitiesForActor rejects.
  const broad = listPrimitivesForActor('specialist');
  const strict = listCapabilitiesForActor('specialist');
  // strict must be a strict subset
  for (const id of strict) {
    assert.ok(broad.includes(id), `strict set primitive '${id}' must also be in broad set`);
  }
  // and strictly smaller (some broad-set primitives have no `actors` field)
  assert.ok(strict.length < broad.length, 'strict must be a proper subset of broad');
});
