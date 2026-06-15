#!/usr/bin/env node
// SECURITY — inbox-authority SIGN/VERIFY parity (anti-impersonation). The SIGN side lives here
// (@nomik/platform, where the producers run); the VERIFY side ships dependency-free in the sandbox
// worker (agent-runtime/shared/inboxAuthority.ts). The two CANNOT import each other (the worker
// bundle excludes @nomik/platform). This test pins the cross-boundary wire contract so a change to
// one half that desyncs the other is caught in CI: the JWT alg + issuer + audience, and the exact
// `inbox` bound-claim object shape (keys + string coercion) the verifier reconstructs and compares.
//
// Run: node --test test/inbox-authority-parity-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));

// A throwaway keypair just for signing (the env is the only way to inject the private key).
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.SERVICE_S2S_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
process.env.SERVICE_S2S_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const { signInboxAuthority, buildInboxAuthorityClaims, SERVICE_ISSUER, SERVICE_AUDIENCE } = await import('@nomik/platform');

function decodeJwt(token) {
  const [h, p] = token.split('.');
  const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  return { header: JSON.parse(b64(h)), payload: JSON.parse(b64(p)) };
}

test('sign side stamps RS256 + the s2s issuer/audience the verifier pins', () => {
  const token = signInboxAuthority('runtime-api', { workspaceId: 'ws-1', from: 'system.approval', to: 'agent.b', wakeAuthorized: true });
  const { header, payload } = decodeJwt(token);
  assert.equal(header.alg, 'RS256', 'verifier rejects any non-RS256 (alg-confusion guard)');
  assert.equal(payload.iss, SERVICE_ISSUER);
  assert.equal(payload.aud, SERVICE_AUDIENCE);
  // The verifier pins these literal values (it can't import the platform constants).
  assert.equal(SERVICE_ISSUER, 'agentworkspace-services');
  assert.equal(SERVICE_AUDIENCE, 'agentworkspace-services');
});

test('the `inbox` bound-claim object matches the verifier reconstruction (keys + coercion)', () => {
  const input = { workspaceId: 'ws-1', from: 'system.ask', to: 'agent.b', type: 'user_answer', wakeAuthorized: true, askId: 'ask-9' };
  const token = signInboxAuthority('runtime-api', input);
  const { payload } = decodeJwt(token);
  // The signed claims must equal buildInboxAuthorityClaims AND the verifier's envelopeClaims shape:
  // { w, f, t, wake:'1'|'0', ty?, ap?, ak? } with string coercion + omitted optionals absent.
  assert.deepEqual(payload.inbox, { w: 'ws-1', f: 'system.ask', t: 'agent.b', wake: '1', ty: 'user_answer', ak: 'ask-9' });
  assert.deepEqual(payload.inbox, buildInboxAuthorityClaims(input));
});

test('wakeAuthorized coerces to "0" when false/absent; optionals omitted', () => {
  assert.deepEqual(buildInboxAuthorityClaims({ workspaceId: 'w', from: 'system.board', to: 'a' }), { w: 'w', f: 'system.board', t: 'a', wake: '0' });
  assert.deepEqual(buildInboxAuthorityClaims({ workspaceId: 'w', from: 'system.board', to: 'a', wakeAuthorized: true }), { w: 'w', f: 'system.board', t: 'a', wake: '1' });
});

test('approval binding includes approvalId (ap) — the cross-approval replay guard', () => {
  const c = buildInboxAuthorityClaims({ workspaceId: 'w', from: 'system.approval', to: 'a', type: 'approval_resolved', approvalId: 'ap-7', wakeAuthorized: true });
  assert.equal(c.ap, 'ap-7');
  assert.equal(c.ty, 'approval_resolved');
});

test('PARITY: the verifier source declares the SAME bound-field keys + issuer/audience as the signer', () => {
  // Guard against silent drift: assert the verify-side source literally contains the claim keys +
  // the pinned issuer/audience. A rename on either side that desyncs the wire trips this.
  const verifySrc = readFileSync(resolve(__dirname, '../../../agent-runtime/shared/inboxAuthority.ts'), 'utf8');
  for (const key of ['w:', 'f:', 't:', 'wake:', 'claims.ty', 'claims.ap', 'claims.ak']) {
    assert.ok(verifySrc.includes(key), `verifier must reconstruct claim key ${key}`);
  }
  assert.ok(verifySrc.includes("EXPECTED_ISSUER = 'agentworkspace-services'"), 'verifier issuer must match SERVICE_ISSUER');
  assert.ok(verifySrc.includes("EXPECTED_AUDIENCE = 'agentworkspace-services'"), 'verifier audience must match SERVICE_AUDIENCE');
  // The CLAIM namespace key must match on both sides.
  assert.ok(verifySrc.includes("const CLAIM = 'inbox'"), 'verifier claim namespace must equal INBOX_AUTHORITY_CLAIM');
});
