#!/usr/bin/env tsx
// Tier 2 — Google Workspace + Plaid JWKS-based cryptographic verifiers.
//
// Both verifiers replaced their previous structural-only checks (header
// presence + payload-decode only) with full crypto verify against a
// rotating key set. This test:
//
//   1. Generates a test key pair locally (no network calls).
//   2. Synthesizes a JWKS containing the test public key.
//   3. Injects the JWKS resolver via the public test seam so the production
//      verifier code runs unmodified against test-issued tokens.
//   4. Exercises positive + negative branches (good token, bad signature,
//      wrong issuer, wrong audience, expired, missing kid).
//
// Google Workspace test seam: __setJwksResolverForTests on the shared
//   webhooks/jwks helper.
// Plaid test seam: fetchImpl + __clearPlaidKeyCacheForTests on the Plaid
//   adapter (Plaid's key endpoint isn't a public JWKS — it's a POST with
//   client creds per-kid, so the adapter has its own fetcher).

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { SignJWT, exportJWK, importJWK, createLocalJWKSet, type JWK } from 'jose';

import {
  verifyGoogleWorkspaceSignature,
  classifyGoogleWorkspaceEvent,
} from '../../src/modules/connectors/adapters/google_workspace/webhook';
import {
  verifyPlaidSignature,
  classifyPlaidEvent,
  __clearPlaidKeyCacheForTests,
} from '../../src/modules/connectors/adapters/plaid/webhook';
import { __setJwksResolverForTests } from '../../src/modules/connectors/webhooks/jwks';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_AUDIENCE = 'https://test.nomik.dev/webhooks/google';

// ──────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────

async function makeTestRsaKey(kid: string): Promise<{ jwk: JWK; signKey: import('jose').KeyLike }> {
  // jose recommends generateKeyPair but to avoid the dynamic import dance
  // we use Node's crypto + importJWK. RS256 = RSA-SHA256.
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pubJwk = await exportJWK(publicKey);
  const privJwk = await exportJWK(privateKey);
  pubJwk.kid = kid;
  pubJwk.alg = 'RS256';
  pubJwk.use = 'sig';
  const signKey = await importJWK(privJwk, 'RS256');
  return { jwk: pubJwk as JWK, signKey: signKey as import('jose').KeyLike };
}

async function makeTestEs256Key(kid: string): Promise<{ jwk: JWK; signKey: import('jose').KeyLike }> {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pubJwk = await exportJWK(publicKey);
  const privJwk = await exportJWK(privateKey);
  pubJwk.kid = kid;
  pubJwk.alg = 'ES256';
  pubJwk.use = 'sig';
  const signKey = await importJWK(privJwk, 'ES256');
  return { jwk: pubJwk as JWK, signKey: signKey as import('jose').KeyLike };
}

// ──────────────────────────────────────────────────────────────────────────
// Google Workspace
// ──────────────────────────────────────────────────────────────────────────

test('google_workspace: valid signed JWT → true', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-1');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
    .setIssuer('https://accounts.google.com')
    .setAudience(GOOGLE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signKey);
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${jwt}`, GOOGLE_AUDIENCE);
  assert.equal(ok, true);
});

test('google_workspace: tampered signature → false', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-2');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-2' })
    .setIssuer('https://accounts.google.com')
    .setAudience(GOOGLE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signKey);
  // Flip a byte of the signature (the last segment) — must remain valid base64url.
  const parts = jwt.split('.');
  parts[2] = parts[2]!.slice(0, -2) + (parts[2]!.endsWith('AA') ? 'BB' : 'AA');
  const tampered = parts.join('.');
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${tampered}`, GOOGLE_AUDIENCE);
  assert.equal(ok, false);
});

test('google_workspace: wrong audience → false', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-3');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-3' })
    .setIssuer('https://accounts.google.com')
    .setAudience('https://attacker.example/webhook')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signKey);
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${jwt}`, GOOGLE_AUDIENCE);
  assert.equal(ok, false);
});

test('google_workspace: wrong issuer → false', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-4');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-4' })
    .setIssuer('https://attacker.example')
    .setAudience(GOOGLE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signKey);
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${jwt}`, GOOGLE_AUDIENCE);
  assert.equal(ok, false);
});

test('google_workspace: expired → false', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-5');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const past = Math.floor(Date.now() / 1000) - 3600;
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-5' })
    .setIssuer('accounts.google.com')
    .setAudience(GOOGLE_AUDIENCE)
    .setIssuedAt(past - 600)
    .setExpirationTime(past)
    .sign(signKey);
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${jwt}`, GOOGLE_AUDIENCE);
  assert.equal(ok, false);
});

test('google_workspace: missing Bearer prefix → false', async () => {
  const ok = await verifyGoogleWorkspaceSignature('xxx.yyy.zzz', GOOGLE_AUDIENCE);
  assert.equal(ok, false);
});

test('google_workspace: missing audience config → false', async () => {
  const { jwk, signKey } = await makeTestRsaKey('test-key-6');
  const jwks = createLocalJWKSet({ keys: [jwk] });
  __setJwksResolverForTests(GOOGLE_JWKS_URL, jwks);
  const jwt = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key-6' })
    .setIssuer('https://accounts.google.com')
    .setAudience(GOOGLE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signKey);
  const ok = await verifyGoogleWorkspaceSignature(`Bearer ${jwt}`, '');
  assert.equal(ok, false);
});

test('google_workspace classifier: Gmail history → mention', () => {
  const r = classifyGoogleWorkspaceEvent({ emailAddress: 'u@x.com', historyId: '123' });
  assert.equal(r.class, 'mention');
});

test('google_workspace classifier: Calendar change → routine', () => {
  const r = classifyGoogleWorkspaceEvent({ resourceState: 'exists' });
  assert.equal(r.class, 'routine');
  assert.equal(r.reason, 'calendar_change');
});

// ──────────────────────────────────────────────────────────────────────────
// Plaid
// ──────────────────────────────────────────────────────────────────────────

interface MakePlaidJwsOpts {
  bodyHash: string;
  /** Override iat for clock-skew tests. */
  iatOverride?: number;
}

async function makePlaidJws(
  signKey: import('jose').KeyLike,
  kid: string,
  opts: MakePlaidJwsOpts,
): Promise<string> {
  const builder = new SignJWT({ request_body_sha256: opts.bodyHash })
    .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' });
  if (opts.iatOverride !== undefined) {
    builder.setIssuedAt(opts.iatOverride);
  } else {
    builder.setIssuedAt();
  }
  return builder.sign(signKey);
}

/** Build a Plaid mock fetcher that returns the given JWK for a kid match. */
function plaidKeyFetcher(kid: string, jwk: JWK): typeof fetch {
  return (async (_url: any, init: any) => {
    const body = JSON.parse(init?.body ?? '{}') as { key_id?: string };
    if (body.key_id !== kid) {
      return new Response(JSON.stringify({ error: 'unknown kid' }), { status: 404 });
    }
    return new Response(JSON.stringify({ key: jwk }), { status: 200 });
  }) as unknown as typeof fetch;
}

test('plaid: valid signed JWS + matching body hash → true', async () => {
  __clearPlaidKeyCacheForTests();
  const { jwk, signKey } = await makeTestEs256Key('plaid-test-1');
  const body = JSON.stringify({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE' });
  const hash = createHash('sha256').update(body).digest('hex');
  const jws = await makePlaidJws(signKey, 'plaid-test-1', { bodyHash: hash });
  const ok = await verifyPlaidSignature(body, jws, {
    fetchImpl: plaidKeyFetcher('plaid-test-1', jwk),
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
  });
  assert.equal(ok, true);
});

test('plaid: body hash mismatch → false', async () => {
  __clearPlaidKeyCacheForTests();
  const { jwk, signKey } = await makeTestEs256Key('plaid-test-2');
  const body = JSON.stringify({ webhook_type: 'TRANSACTIONS' });
  // Sign with a hash of "different body" so the claim mismatches the actual body.
  const wrongHash = createHash('sha256').update('different body').digest('hex');
  const jws = await makePlaidJws(signKey, 'plaid-test-2', { bodyHash: wrongHash });
  const ok = await verifyPlaidSignature(body, jws, {
    fetchImpl: plaidKeyFetcher('plaid-test-2', jwk),
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
  });
  assert.equal(ok, false);
});

test('plaid: tampered signature → false', async () => {
  __clearPlaidKeyCacheForTests();
  const { jwk, signKey } = await makeTestEs256Key('plaid-test-3');
  const body = JSON.stringify({ webhook_type: 'TRANSACTIONS' });
  const hash = createHash('sha256').update(body).digest('hex');
  const jws = await makePlaidJws(signKey, 'plaid-test-3', { bodyHash: hash });
  const parts = jws.split('.');
  parts[2] = parts[2]!.slice(0, -2) + (parts[2]!.endsWith('AA') ? 'BB' : 'AA');
  const tampered = parts.join('.');
  const ok = await verifyPlaidSignature(body, tampered, {
    fetchImpl: plaidKeyFetcher('plaid-test-3', jwk),
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
  });
  assert.equal(ok, false);
});

test('plaid: stale iat (replay attack) → false', async () => {
  __clearPlaidKeyCacheForTests();
  const { jwk, signKey } = await makeTestEs256Key('plaid-test-4');
  const body = JSON.stringify({ webhook_type: 'TRANSACTIONS' });
  const hash = createHash('sha256').update(body).digest('hex');
  const stale = Math.floor(Date.now() / 1000) - 3600; // 1h old
  const jws = await makePlaidJws(signKey, 'plaid-test-4', { bodyHash: hash, iatOverride: stale });
  const ok = await verifyPlaidSignature(body, jws, {
    fetchImpl: plaidKeyFetcher('plaid-test-4', jwk),
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
  });
  assert.equal(ok, false);
});

test('plaid: key endpoint returns 404 → false', async () => {
  __clearPlaidKeyCacheForTests();
  const { jwk, signKey } = await makeTestEs256Key('plaid-test-5');
  const body = JSON.stringify({});
  const hash = createHash('sha256').update(body).digest('hex');
  const jws = await makePlaidJws(signKey, 'plaid-test-5', { bodyHash: hash });
  // Mock returns 404 for any kid (force the cache miss to fail).
  const failingFetch = (async () => new Response(JSON.stringify({}), { status: 404 })) as unknown as typeof fetch;
  // Suppress the unused warning — jwk + signKey are kept for symmetry.
  void jwk;
  const ok = await verifyPlaidSignature(body, jws, {
    fetchImpl: failingFetch,
    clientId: 'fake-client',
    clientSecret: 'fake-secret',
  });
  assert.equal(ok, false);
});

test('plaid: missing credentials → false (cannot fetch key)', async () => {
  __clearPlaidKeyCacheForTests();
  const { signKey } = await makeTestEs256Key('plaid-test-6');
  const body = JSON.stringify({});
  const hash = createHash('sha256').update(body).digest('hex');
  const jws = await makePlaidJws(signKey, 'plaid-test-6', { bodyHash: hash });
  const ok = await verifyPlaidSignature(body, jws, {
    clientId: '',
    clientSecret: '',
  });
  assert.equal(ok, false);
});

test('plaid: missing kid header → false', async () => {
  const ok = await verifyPlaidSignature('body', 'malformed.jws.no_kid');
  assert.equal(ok, false);
});

test('plaid: empty header → false', async () => {
  const ok = await verifyPlaidSignature('body', '');
  assert.equal(ok, false);
});

test('plaid classifier: TRANSACTIONS.SYNC_UPDATES_AVAILABLE → routine', () => {
  const r = classifyPlaidEvent({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE' });
  assert.equal(r.class, 'routine');
  assert.equal(r.reason, 'sync_due');
});

test('plaid classifier: ITEM.ERROR → threshold', () => {
  const r = classifyPlaidEvent({ webhook_type: 'ITEM', webhook_code: 'ERROR' });
  assert.equal(r.class, 'threshold');
});
