#!/usr/bin/env tsx
// WS-WORKFLOWS P0 — public webhook ingress hardening (§9 DoD "endpoint hardened").
// Headless: drives WorkflowHookController.handle directly with a stub repo +
// runner + mock req/res — no broker, no HTTP server, no DB. Covers the security
// contract: HMAC verify, replay window, body cap, unknown token, and the
// fire-on-valid path.
//
// Run: pnpm exec tsx --test test/workflows-hook-controller-test.ts

// Vault key before importing @nomik/platform (encryptSecret reads it at load).
if (!process.env.PLATFORM_VAULT_KEY) process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { encryptSecret } from '@nomik/platform';
import { hmacSha256Hex } from '../src/modules/connectors/webhooks/hmac';
import { WorkflowHookController } from '../src/modules/workflows/presentation/workflowHookRoutes';

const WS = '11111111-1111-4111-8111-111111111111';
const SECRET = 'whsec_test_0123456789abcdef';

// A trigger row as getTriggerByToken would return it (secret stored encrypted).
function triggerFor(token: string, opts: { enabled?: boolean; filter?: unknown } = {}) {
  return {
    id: 'wft_test',
    workspaceId: WS,
    workflowId: 'wf_test',
    matchFilter: opts.filter ?? null,
    webhookSecretCiphertext: encryptSecret(SECRET, WS),
    enabled: opts.enabled ?? true,
  };
}

function makeController(opts: {
  trigger: ReturnType<typeof triggerFor> | null;
  onFire?: (input: unknown) => void;
}) {
  const repo = {
    getTriggerByToken: async (_t: string) => opts.trigger,
  } as never;
  const runner = {
    createAndStartRun: async (input: unknown) => {
      opts.onFire?.(input);
      return { runId: 'wfr_fired', status: 'pending' as const };
    },
  };
  return new WorkflowHookController(repo, () => runner as never);
}

// Mock req/res. `header()` is case-insensitive like Express.
function mockReq(opts: { token?: string; rawBody?: Buffer; headers?: Record<string, string> }): Request {
  const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    params: { token: opts.token ?? 'tok_test' },
    rawBody: opts.rawBody,
    header: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

function mockRes(): Response & { _status: number; _json: unknown } {
  const r: Partial<Response> & { _status: number; _json: unknown } = {
    _status: 0,
    _json: undefined,
    status(code: number) { (this as { _status: number })._status = code; return this as Response; },
    json(body: unknown) { (this as { _json: unknown })._json = body; return this as Response; },
    setHeader() { return this as unknown as Response; },
    type() { return this as Response; },
    send() { return this as Response; },
  };
  return r as Response & { _status: number; _json: unknown };
}

function sign(body: string, ts: number, secret = SECRET): Record<string, string> {
  return {
    'X-Nomik-Signature': hmacSha256Hex(secret, `${ts}.${body}`),
    'X-Nomik-Timestamp': String(ts),
  };
}

const nowSec = () => Math.floor(Date.now() / 1000);

test('hook: valid signed delivery → 202 and fires the workflow', async () => {
  const body = JSON.stringify({ id: 'evt_1', amount_cents: 25000 });
  let fired: unknown = null;
  const ctrl = makeController({ trigger: triggerFor('tok_test'), onFire: (i) => { fired = i; } });
  const res = mockRes();
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers: sign(body, nowSec()) }), res);
  assert.equal(res._status, 202, `expected 202, got ${res._status}`);
  assert.ok(fired, 'should have fired createAndStartRun');
  assert.equal((fired as { workspaceId: string }).workspaceId, WS, 'fires in the token-bound workspace');
});

test('hook: bad signature → 401, does not fire', async () => {
  const body = JSON.stringify({ id: 'evt_2' });
  let fired = false;
  const ctrl = makeController({ trigger: triggerFor('tok_test'), onFire: () => { fired = true; } });
  const res = mockRes();
  const headers = sign(body, nowSec(), 'wrong-secret'); // signed with the wrong key
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers }), res);
  assert.equal(res._status, 401, `expected 401, got ${res._status}`);
  assert.equal(fired, false, 'must NOT fire on a bad signature');
});

test('hook: stale timestamp → 403 (replay window)', async () => {
  const body = JSON.stringify({ id: 'evt_3' });
  const ctrl = makeController({ trigger: triggerFor('tok_test') });
  const res = mockRes();
  const staleTs = nowSec() - 10_000; // way outside the 5-min window
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers: sign(body, staleTs) }), res);
  assert.equal(res._status, 403, `expected 403, got ${res._status}`);
});

test('hook: oversize body → 413', async () => {
  const big = Buffer.alloc(1_000_001, 0x61); // 1 byte over the 1 MB cap
  const ctrl = makeController({ trigger: triggerFor('tok_test') });
  const res = mockRes();
  await ctrl.handle(mockReq({ rawBody: big, headers: sign(big.toString('utf8'), nowSec()) }), res);
  assert.equal(res._status, 413, `expected 413, got ${res._status}`);
});

test('hook: unknown / disabled token → 404 (no oracle)', async () => {
  const body = JSON.stringify({ id: 'evt_4' });
  const ctrl = makeController({ trigger: null });
  const res = mockRes();
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers: sign(body, nowSec()) }), res);
  assert.equal(res._status, 404, `expected 404 for unknown token, got ${res._status}`);
});

test('hook: missing signature → 401', async () => {
  const body = JSON.stringify({ id: 'evt_5' });
  const ctrl = makeController({ trigger: triggerFor('tok_test') });
  const res = mockRes();
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers: {} }), res);
  assert.equal(res._status, 401, `expected 401 for missing signature, got ${res._status}`);
});

test('hook: filter no-match → 202 fired:false (accepted, no run)', async () => {
  const body = JSON.stringify({ id: 'evt_6', amount_cents: 100 });
  let fired = false;
  const ctrl = makeController({
    trigger: triggerFor('tok_test', { filter: { payloadGte: { key: 'amount_cents', threshold: 10000 } } }),
    onFire: () => { fired = true; },
  });
  const res = mockRes();
  await ctrl.handle(mockReq({ rawBody: Buffer.from(body), headers: sign(body, nowSec()) }), res);
  assert.equal(res._status, 202, `expected 202, got ${res._status}`);
  assert.equal((res._json as { fired?: boolean }).fired, false, 'filter miss must not fire');
  assert.equal(fired, false);
});
