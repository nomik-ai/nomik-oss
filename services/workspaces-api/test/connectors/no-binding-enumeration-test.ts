#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §4 / D-CPBH-13 — anti-enumeration gate.
//
// An AGENT must not be able to learn that a colleague connected a personal account of a given
// kind. So a resolver `principal_binding_mismatch` (the kind exists, but only as another member's
// personal binding) must return a response BYTE-IDENTICAL to the plain no-binding case — same
// status, type, code, detail. A HUMAN who explicitly named such a connection gets the honest 403.
// The `connection_ambiguous` case is a 409 carrying the account labels to pick from.
//
// Pure unit test over the exported HTTP mappers — MUST FAIL on pre-fix code (which returned a
// distinct 403 `principal-binding-mismatch` to agents, confirming the binding's existence).
//
// Run: pnpm exec tsx --test test/connectors/no-binding-enumeration-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapResolveError, noBinding } from '../../src/modules/connectors/ConnectorsController';

interface Captured { status: number; body: any; contentType?: string }

// The canonical ApiResponse problem envelope stamps a fresh requestId + timestamp
// per call; those are non-deterministic and reveal NOTHING about binding existence.
// The anti-enumeration property is about the leak-bearing fields (status/type/code/
// detail/instance), so normalize the volatile metadata away before the byte-identity
// comparison.
function stripVolatile(cap: Captured): Captured {
  const body = cap.body && typeof cap.body === 'object'
    ? { ...cap.body, requestId: undefined, timestamp: undefined }
    : cap.body;
  return { ...cap, body };
}

function makeRes(): { res: any; cap: Captured } {
  const cap: Captured = { status: 0, body: undefined };
  const res: any = {
    req: { path: '/v1/test' },
    setHeader: (k: string, v: string) => { if (k.toLowerCase() === 'content-type') cap.contentType = v; },
    status: (s: number) => { cap.status = s; return res; },
    json: (b: unknown) => { cap.body = b; return res; },
  };
  return { res, cap };
}

test('agent: principal_binding_mismatch is BYTE-IDENTICAL to binding_required (no enumeration)', () => {
  const a = makeRes();
  mapResolveError(a.res, { ok: false, code: 'principal_binding_mismatch', detail: 'personal to another member' }, 'agent');
  const b = makeRes();
  mapResolveError(b.res, { ok: false, code: 'binding_required', detail: 'no usable binding' }, 'agent');
  assert.deepEqual(stripVolatile(a.cap), stripVolatile(b.cap), 'agent-facing mismatch must be indistinguishable from no-binding');
  assert.equal(a.cap.status, 404);
  assert.equal(a.cap.body.type, 'https://api.nomik.ai/problems/binding-not-found');
  assert.equal(a.cap.body.code, 'binding-not-found');
});

test('agent: a foreign-personal mismatch matches noBinding() exactly', () => {
  const viaMap = makeRes();
  mapResolveError(viaMap.res, { ok: false, code: 'principal_binding_mismatch', detail: 'x' }, 'agent');
  const viaNoBinding = makeRes();
  noBinding(viaNoBinding.res);
  assert.deepEqual(stripVolatile(viaMap.cap), stripVolatile(viaNoBinding.cap));
});

test('human: principal_binding_mismatch gets the HONEST 403 (distinct from no-binding)', () => {
  const h = makeRes();
  mapResolveError(h.res, { ok: false, code: 'principal_binding_mismatch', detail: 'x' }, 'human');
  assert.equal(h.cap.status, 403);
  assert.equal(h.cap.body.code, 'principal-binding-mismatch');
  // ...and that is NOT the same as the no-binding shape a human would otherwise see.
  const nb = makeRes();
  noBinding(nb.res);
  assert.notDeepEqual(h.cap, nb.cap);
});

test('connection_ambiguous → 409 carrying the account labels to disambiguate', () => {
  const r = makeRes();
  mapResolveError(r.res, { ok: false, code: 'connection_ambiguous', detail: 'pick one', labels: ['personal', 'firm'] }, 'agent');
  assert.equal(r.cap.status, 409);
  assert.equal(r.cap.body.code, 'connection-ambiguous');
  assert.deepEqual(r.cap.body.labels, ['personal', 'firm']);
});

test('connection_not_active → 410', () => {
  const r = makeRes();
  mapResolveError(r.res, { ok: false, code: 'connection_not_active', detail: 'revoked' }, 'agent');
  assert.equal(r.cap.status, 410);
});
