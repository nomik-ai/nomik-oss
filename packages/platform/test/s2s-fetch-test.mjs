#!/usr/bin/env node
// P1.6 — unit test for createS2sFetch.
//
// Locks four invariants:
//   1. Outbound carries `Authorization: Bearer <s2s-token>` (verifiable via
//      verifyServiceToken).
//   2. Outbound carries `X-Request-Id: <inboundId>` when invoked inside a
//      withLogContext({ requestId }) scope.
//   3. Outbound OMITS `X-Request-Id` when no AsyncLocalStorage context is
//      bound (never falsifies a fresh id).
//   4. Caller-supplied `Authorization` / `X-Request-Id` headers WIN over the
//      auto-set ones — explicit caller intent is never overridden.
//
// Generates a throwaway RSA keypair in-process to avoid dependence on the
// dev-env SERVICE_S2S_* envs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

process.env.SERVICE_S2S_PRIVATE_KEY = privateKey;
process.env.SERVICE_S2S_PUBLIC_KEY = publicKey;

const { createS2sFetch, verifyServiceToken, withLogContext } = await import('../dist/index.js');

function makeStubFetch() {
  const calls = [];
  const stub = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('ok', { status: 200 });
  };
  return { stub, calls };
}

test('mints Authorization and forwards inbound X-Request-Id', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'agents-api', fetchImpl: stub });

  await withLogContext({ requestId: 'req_abc12345' }, async () => {
    await s2s('http://runtime-api:3104/api/sandbox/_s2s/sessions', { method: 'POST' });
  });

  assert.equal(calls.length, 1);
  const headers = new Headers(calls[0].init.headers);
  const authz = headers.get('authorization');
  assert.ok(authz?.startsWith('Bearer '), `expected Bearer token, got ${authz}`);
  const token = authz.slice('Bearer '.length);

  const verified = await verifyServiceToken(token, { expectedCaller: 'agents-api' });
  assert.ok(verified, 'verifyServiceToken returned null');
  assert.equal(verified.caller, 'agents-api');

  assert.equal(headers.get('x-request-id'), 'req_abc12345');
});

test('omits X-Request-Id when AsyncLocalStorage is unbound', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'workspaces-api', fetchImpl: stub });

  await s2s('http://runtime-api:3104/health');

  assert.equal(calls.length, 1);
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('x-request-id'), null);
  assert.ok(headers.get('authorization')?.startsWith('Bearer '));
});

test('caller-supplied Authorization wins over auto-mint', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'agents-api', fetchImpl: stub });

  await s2s('http://runtime-api:3104/health', {
    headers: { Authorization: 'Bearer caller-token' },
  });

  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('authorization'), 'Bearer caller-token');
});

test('caller-supplied X-Request-Id wins over ALS-derived id', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'agents-api', fetchImpl: stub });

  await withLogContext({ requestId: 'als-id' }, async () => {
    await s2s('http://runtime-api:3104/health', {
      headers: { 'X-Request-Id': 'caller-id' },
    });
  });

  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('x-request-id'), 'caller-id');
});

test('binds per-call claims into the minted token (workspace scope)', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'runtime-api', fetchImpl: stub });

  const wsId = '11111111-1111-1111-1111-111111111111';
  await s2s(
    'http://workspaces-api:3103/v1/internal/_s2s/approvals/pending',
    { method: 'GET' },
    { claims: { workspaceId: wsId } },
  );

  assert.equal(calls.length, 1);
  const token = new Headers(calls[0].init.headers).get('authorization').slice('Bearer '.length);
  const verified = await verifyServiceToken(token, { expectedCaller: 'runtime-api' });
  assert.ok(verified, 'verifyServiceToken returned null');
  assert.equal(verified.claims.workspaceId, wsId, 'workspaceId claim must round-trip through the token');
});

test('omits the claims payload when no per-call claims are passed', async () => {
  const { stub, calls } = makeStubFetch();
  const s2s = createS2sFetch({ callerService: 'runtime-api', fetchImpl: stub });

  await s2s('http://workspaces-api:3103/health', { method: 'GET' });

  const token = new Headers(calls[0].init.headers).get('authorization').slice('Bearer '.length);
  const verified = await verifyServiceToken(token, { expectedCaller: 'runtime-api' });
  assert.ok(verified, 'verifyServiceToken returned null');
  assert.equal(verified.claims.workspaceId, undefined, 'a claimless call must not carry a workspaceId claim');
});

test('rejects empty callerService at factory time', () => {
  assert.throws(() => createS2sFetch({ callerService: '' }), /non-empty callerService/);
});
