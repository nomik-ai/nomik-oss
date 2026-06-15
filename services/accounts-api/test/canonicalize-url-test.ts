#!/usr/bin/env tsx
// Locks the retired-host canonicalizer (services/accounts-api/src/config/canonicalizeUrl.ts):
// console.nomik.ai is permanently retired, so no transactional-email link or SSO
// return may ever embed it — even if a host's APP_URL is stale. No infra needed.
//
// Run: pnpm --filter @agentworkspace/accounts-api exec tsx --test test/canonicalize-url-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalizePublicUrl } from '../src/config/canonicalizeUrl';

test('rewrites the retired console host to app, origin in → origin out', () => {
  assert.equal(canonicalizePublicUrl('https://console.nomik.ai'), 'https://app.nomik.ai');
  assert.equal(canonicalizePublicUrl('https://console.nomik.ai/'), 'https://app.nomik.ai');
});

test('preserves path + query when rewriting (the reset-link case)', () => {
  assert.equal(
    canonicalizePublicUrl('https://console.nomik.ai/auth/reset-password?token=abc123'),
    'https://app.nomik.ai/auth/reset-password?token=abc123',
  );
  assert.equal(canonicalizePublicUrl('https://console.nomik.ai/sso/error'), 'https://app.nomik.ai/sso/error');
});

test('is exact by hostname — no substring false-positives', () => {
  // A look-alike host is NOT the retired console and must pass through untouched.
  assert.equal(canonicalizePublicUrl('https://console.nomik.ai.evil.com/x'), 'https://console.nomik.ai.evil.com/x');
  assert.equal(canonicalizePublicUrl('https://app.nomik.ai/auth/reset-password'), 'https://app.nomik.ai/auth/reset-password');
});

test('leaves non-retired hosts (and dev localhost) alone', () => {
  assert.equal(canonicalizePublicUrl('http://localhost:3105'), 'http://localhost:3105');
  assert.equal(canonicalizePublicUrl('https://app.nomik.ai'), 'https://app.nomik.ai');
});

test('returns non-URL strings unchanged', () => {
  assert.equal(canonicalizePublicUrl('not a url'), 'not a url');
  assert.equal(canonicalizePublicUrl(''), '');
});
