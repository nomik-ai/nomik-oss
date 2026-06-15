#!/usr/bin/env node
// PR2 of WS-SSO-V1-GOOGLE-GITHUB.md — generic OAuth state envelope + Redis
// single-use nonce store. Pure-crypto behavior is exercised in-process;
// Redis behavior runs against a real Redis when REDIS_HOST is reachable, and
// falls back to the fail-CLOSED assertion when REDIS_DENYLIST_DISABLED=true.
//
// Run: node --test test/oauth-state-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Redis from 'ioredis';
import {
  mintState,
  verifyState,
  reserveNonce,
  consumeNonce,
  loadOAuthSecret,
  __resetNonceClient,
} from '../dist/oauth/state.js';

const SECRET_ENV = 'TEST_OAUTH_STATE_SECRET';
process.env[SECRET_ENV] = 'test-oauth-state-secret-32-or-more-chars-padding';
const SECRET = loadOAuthSecret(SECRET_ENV);

test('mintState + verifyState round-trip preserves payload + adds nonce/exp', () => {
  const payload = { foo: 'bar', n: 42 };
  const minted = mintState(payload, { secret: SECRET });
  assert.match(minted.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(minted.payload.foo, 'bar');
  assert.equal(minted.payload.n, 42);
  assert.equal(typeof minted.payload.nonce, 'string');
  assert.ok(minted.payload.nonce.length >= 32, 'nonce ≥16 bytes hex');
  assert.equal(typeof minted.payload.exp, 'number');
  assert.ok(minted.payload.exp > Date.now(), 'exp in the future');

  const verified = verifyState(minted.token, { secret: SECRET });
  assert.deepEqual(verified, minted.payload);
});

test('verifyState rejects tampered payload', () => {
  const { token } = mintState({ foo: 'bar' }, { secret: SECRET });
  const [payloadB64, sigB64] = token.split('.');
  // Flip a byte in the payload; signature won't match.
  const payloadBytes = Buffer.from(payloadB64, 'base64url');
  payloadBytes[0] ^= 0xff;
  const tampered = `${payloadBytes.toString('base64url')}.${sigB64}`;
  assert.equal(verifyState(tampered, { secret: SECRET }), null);
});

test('verifyState rejects tampered signature', () => {
  const { token } = mintState({ foo: 'bar' }, { secret: SECRET });
  const [payloadB64, sigB64] = token.split('.');
  const sigBytes = Buffer.from(sigB64, 'base64url');
  sigBytes[0] ^= 0xff;
  const tampered = `${payloadB64}.${sigBytes.toString('base64url')}`;
  assert.equal(verifyState(tampered, { secret: SECRET }), null);
});

test('verifyState rejects wrong secret', () => {
  process.env.OTHER_OAUTH_STATE_SECRET = 'unrelated-secret-32-or-more-chars-padding-x';
  const otherSecret = loadOAuthSecret('OTHER_OAUTH_STATE_SECRET');
  const { token } = mintState({ foo: 'bar' }, { secret: SECRET });
  assert.equal(verifyState(token, { secret: otherSecret }), null);
});

test('verifyState rejects expired token', () => {
  const minted = mintState({ foo: 'bar' }, { secret: SECRET, ttlMs: -1000 });
  assert.equal(verifyState(minted.token, { secret: SECRET }), null);
});

test('verifyState rejects malformed input', () => {
  assert.equal(verifyState('', { secret: SECRET }), null);
  assert.equal(verifyState('not-a-state', { secret: SECRET }), null);
  assert.equal(verifyState('no.dots.here.though.has.dots', { secret: SECRET }), null);
  assert.equal(verifyState('a.b', { secret: SECRET }), null);
});

test('loadOAuthSecret refuses short secrets in production', () => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  process.env.SHORT_SECRET = 'too-short';
  try {
    assert.throws(() => loadOAuthSecret('SHORT_SECRET'), /must be set/);
  } finally {
    process.env.NODE_ENV = prev;
    delete process.env.SHORT_SECRET;
  }
});

test('loadOAuthSecret returns distinct dev fallbacks per env name', () => {
  delete process.env.A_SEC;
  delete process.env.B_SEC;
  const a = loadOAuthSecret('A_SEC');
  const b = loadOAuthSecret('B_SEC');
  assert.notDeepEqual(a, b, 'dev fallback must differ per env name');
});

// ────────────────────────────────────────────────────────────────────────────
// Redis nonce store — runs only against a reachable Redis. Skipped when the
// master "denylist disabled" flag is on (CI sets it sometimes for the in-mem
// fail-CLOSED path).
// ────────────────────────────────────────────────────────────────────────────

const REDIS_HOST = process.env.REDIS_HOST || 'localhost';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);

async function redisReachable() {
  if (process.env.REDIS_DENYLIST_DISABLED === 'true') return false;
  const probe = new Redis({
    host: REDIS_HOST,
    port: REDIS_PORT,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    commandTimeout: 500,
    retryStrategy: () => null,
    lazyConnect: true,
  });
  try {
    await probe.connect();
    await probe.ping();
    await probe.quit();
    return true;
  } catch {
    try { probe.disconnect(); } catch {}
    return false;
  }
}

test('reserveNonce/consumeNonce — single-use round-trip', async (t) => {
  if (!(await redisReachable())) {
    t.skip('Redis unreachable');
    return;
  }
  __resetNonceClient();
  const nonce = `test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const reserved = await reserveNonce(nonce, 60);
  assert.equal(reserved, true, 'first reserve succeeds');

  const reservedAgain = await reserveNonce(nonce, 60);
  assert.equal(reservedAgain, false, 'second reserve for same nonce returns false');

  const consumed = await consumeNonce(nonce);
  assert.equal(consumed, true, 'first consume returns true');

  const consumedAgain = await consumeNonce(nonce);
  assert.equal(consumedAgain, false, 'second consume returns false (key already deleted)');
});

test('consumeNonce returns false for unknown nonce', async (t) => {
  if (!(await redisReachable())) {
    t.skip('Redis unreachable');
    return;
  }
  __resetNonceClient();
  const unknown = `unknown-${Date.now()}`;
  const r = await consumeNonce(unknown);
  assert.equal(r, false);
});

test('reserveNonce throws STATE_STORE_UNAVAILABLE when Redis disabled', async () => {
  const prev = process.env.REDIS_DENYLIST_DISABLED;
  process.env.REDIS_DENYLIST_DISABLED = 'true';
  __resetNonceClient();
  try {
    await assert.rejects(
      () => reserveNonce('any', 60),
      (err) => err.code === 'STATE_STORE_UNAVAILABLE',
    );
    await assert.rejects(
      () => consumeNonce('any'),
      (err) => err.code === 'STATE_STORE_UNAVAILABLE',
    );
  } finally {
    if (prev === undefined) delete process.env.REDIS_DENYLIST_DISABLED;
    else process.env.REDIS_DENYLIST_DISABLED = prev;
    __resetNonceClient();
  }
});
