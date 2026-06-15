// TOOL-ECONOMICS Phase 3 follow-up — JWT agentId claim round-trip.
//
// Verifies the bug fix from the live audit: the new dedicated `agentId` claim flows
// mintAgentJwt → verifyJwt → req.agent.agentId so assertSelf can match URL :agentId
// reliably. The legacy `displayName` field stays untouched for back-compat.

import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';

const platform = await import('../dist/index.js');
const { mintAgentJwt } = platform;

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const KID = 'test-kid-2026-05-31';
const PRINCIPAL_ID = '7916fddd-9c8c-4784-9e62-266935025f35';
const AGENT_ID = 'efb2268e-bf92-440e-89f2-929c65cc15e8';
const WORKSPACE_ID = 'e172cc21-a3ae-4e0e-a821-7d02dd5e518a';

test('mintAgentJwt threads agentId claim into the JWT payload', () => {
  const token = mintAgentJwt({
    agentPrincipalId: PRINCIPAL_ID,
    agentDisplayName: 'Nomik',
    agentId: AGENT_ID,
    workspaceId: WORKSPACE_ID,
    privatePem: privateKey,
    kid: KID,
    issuer: 'agentworkspace-auth',
    audience: 'agentworkspace-users',
  });
  // Decode without verifying — we control the keys; the platform's verifyJwt would
  // pull from JWKS which we can't easily mock here. Decoding proves the claim shape.
  const decoded = jwt.verify(token, publicKey, {
    algorithms: ['RS256'],
    issuer: 'agentworkspace-auth',
    audience: 'agentworkspace-users',
  });
  assert.equal(decoded.principalType, 'agent');
  assert.equal(decoded.principalId, PRINCIPAL_ID);
  assert.equal(decoded.displayName, 'Nomik');
  assert.equal(decoded.agentId, AGENT_ID, 'agentId claim must round-trip into the JWT payload');
});

test('mintAgentJwt without agentId omits the claim (back-compat)', () => {
  const token = mintAgentJwt({
    agentPrincipalId: PRINCIPAL_ID,
    agentDisplayName: 'Nomik',
    // agentId intentionally omitted
    workspaceId: WORKSPACE_ID,
    privatePem: privateKey,
    kid: KID,
    issuer: 'agentworkspace-auth',
    audience: 'agentworkspace-users',
  });
  const decoded = jwt.verify(token, publicKey, {
    algorithms: ['RS256'],
    issuer: 'agentworkspace-auth',
    audience: 'agentworkspace-users',
  });
  assert.equal(decoded.principalType, 'agent');
  assert.equal(decoded.displayName, 'Nomik');
  assert.equal(decoded.agentId, undefined, 'agentId is absent when not passed');
});
