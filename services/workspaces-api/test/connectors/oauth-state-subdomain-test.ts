#!/usr/bin/env tsx
// WS-CONNECTORS-MARKETPLACE — Zendesk subdomain placeholder round-trip test.
//
// Locks the bug-fix: providers whose OAuth host depends on a customer-owned
// subdomain (Zendesk) round-trip the subdomain through the state token so
// the callback's tokenUrl substitution matches what the start route used
// for authorizeUrl. Signature-bound so a tampered/forged subdomain rejects.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mintOAuthState, verifyOAuthState, SUBDOMAIN_REGEX } from '../../src/modules/connectors/oauthState';

// ── SUBDOMAIN_REGEX (RFC 1123 hostname segment) ────────────────────────────

test('SUBDOMAIN_REGEX: accepts valid hostnames', () => {
  for (const s of ['acme', 'acme-corp', 'a', 'acme1', 'a1b2', 'acme-corp-2026']) {
    assert.equal(SUBDOMAIN_REGEX.test(s), true, `should accept "${s}"`);
  }
});

test('SUBDOMAIN_REGEX: rejects leading/trailing hyphen', () => {
  for (const s of ['-acme', 'acme-', '-acme-']) {
    assert.equal(SUBDOMAIN_REGEX.test(s), false, `should reject "${s}"`);
  }
});

test('SUBDOMAIN_REGEX: rejects empty and >63-chars', () => {
  assert.equal(SUBDOMAIN_REGEX.test(''), false);
  assert.equal(SUBDOMAIN_REGEX.test('a'.repeat(64)), false);
});

test('SUBDOMAIN_REGEX: rejects URL-unsafe characters', () => {
  for (const s of ['acme.corp', 'acme_corp', 'acme corp', 'acme/foo', 'acme:8080', '{subdomain}']) {
    assert.equal(SUBDOMAIN_REGEX.test(s), false, `should reject "${s}"`);
  }
});

// ── mint/verify round-trip ─────────────────────────────────────────────────

const WS = '00000000-0000-4000-8000-000000000001';
const PRINCIPAL = '00000000-0000-4000-8000-000000000002';

test('mintOAuthState + verifyOAuthState: subdomain undefined round-trips as undefined', () => {
  const state = mintOAuthState({ workspaceId: WS, principalId: PRINCIPAL, kind: 'github' });
  const verified = verifyOAuthState(state);
  assert.ok(verified);
  assert.equal(verified!.workspaceId, WS);
  assert.equal(verified!.principalId, PRINCIPAL);
  assert.equal(verified!.kind, 'github');
  assert.equal(verified!.subdomain, undefined);
});

test('mintOAuthState + verifyOAuthState: subdomain round-trips correctly', () => {
  const state = mintOAuthState({
    workspaceId: WS, principalId: PRINCIPAL, kind: 'zendesk', subdomain: 'acme-corp',
  });
  const verified = verifyOAuthState(state);
  assert.ok(verified);
  assert.equal(verified!.subdomain, 'acme-corp');
});

test('verifyOAuthState: tampered subdomain (signature breaks) → null', () => {
  const state = mintOAuthState({
    workspaceId: WS, principalId: PRINCIPAL, kind: 'zendesk', subdomain: 'acme',
  });
  // Swap the payload to a different subdomain (signature won't match).
  const [payloadB64, sigB64] = state.split('.');
  // Decode payload → swap subdomain → re-encode → re-attach original signature
  const padded = payloadB64! + '='.repeat((4 - (payloadB64!.length % 4)) % 4);
  const decoded = JSON.parse(
    Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'),
  );
  decoded.subdomain = 'attacker';
  const tamperedPayload = Buffer.from(JSON.stringify(decoded), 'utf8')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const tamperedState = `${tamperedPayload}.${sigB64}`;
  assert.equal(verifyOAuthState(tamperedState), null);
});
