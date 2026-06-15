#!/usr/bin/env tsx
// WS-CONNECTORS Phase E (C13) — per-binding receiver rate-limit gate.
//
// Pure-unit on the webhookRateLimit middleware factory — no PG, no
// NATS, no HTTP boot. Drives the middleware directly with stub req/res
// pairs so we can lock the algorithm at the edge:
//
//   ✓ first N hits → next() called, X-RateLimit-* headers set
//   ✓ hit N+1 → 429 + Retry-After + problem-document body
//   ✓ different bindingIds are independent (separate buckets)
//   ✓ no bindingId → middleware no-ops (downstream handles 400)
//   ✓ X-RateLimit-Remaining counts down with each hit
//
// Wall-clock-dependent: the windowMs assertion is loose (we set a small
// window in the test so the bucket resets fast); production uses 60s.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { webhookRateLimit } from '../../src/modules/connectors/webhookRateLimit';

function makeReq(bindingId: string | undefined): Request {
  return { params: { bindingId }, path: `/v1/webhooks/ws/zapier/${bindingId}` } as unknown as Request;
}

interface Captures {
  res: Response;
  headers: Map<string, string>;
  /** Mutable struct — read AFTER the middleware call to see what landed. */
  state: { status?: number; body?: unknown };
}
function makeRes(): Captures {
  const headers = new Map<string, string>();
  const state: Captures['state'] = {};
  const res = {
    setHeader: (k: string, v: string) => { headers.set(k.toLowerCase(), v); },
    status: (s: number) => { state.status = s; return res; },
    json: (b: unknown) => { state.body = b; },
  } as unknown as Response;
  return { res, state, headers };
}

test('first N hits → next called + headers set', () => {
  const mw = webhookRateLimit({ max: 3, windowMs: 60_000 });
  let nextCalls = 0;
  for (let i = 0; i < 3; i++) {
    const { res, headers } = makeRes();
    mw(makeReq('b1'), res, () => { nextCalls++; });
    assert.equal(headers.get('x-ratelimit-limit'), '3');
    assert.equal(headers.get('x-ratelimit-remaining'), String(2 - i));
  }
  assert.equal(nextCalls, 3);
});

test('hit N+1 → 429 + Retry-After + problem document', () => {
  const mw = webhookRateLimit({ max: 2, windowMs: 60_000 });
  let nextCalls = 0;
  for (let i = 0; i < 2; i++) {
    mw(makeReq('b2'), makeRes().res, () => { nextCalls++; });
  }
  const cap = makeRes();
  mw(makeReq('b2'), cap.res, () => { nextCalls++; });
  assert.equal(nextCalls, 2, 'over-limit hit did NOT call next');
  assert.equal(cap.state.status, 429);
  assert.ok((cap.headers.get('retry-after') ?? '').length > 0);
  const body = cap.state.body as { status?: number; type?: string };
  assert.equal(body?.status, 429);
  assert.ok(body?.type?.includes('rate-limit-exceeded'));
});

test('different bindingIds are independent buckets', () => {
  const mw = webhookRateLimit({ max: 2, windowMs: 60_000 });
  // Saturate b3.
  mw(makeReq('b3'), makeRes().res, () => undefined);
  mw(makeReq('b3'), makeRes().res, () => undefined);
  const cap = makeRes();
  mw(makeReq('b3'), cap.res, () => undefined);
  assert.equal(cap.state.status, 429, 'b3 over the cap');
  // b4 is untouched.
  let nextCalls = 0;
  mw(makeReq('b4'), makeRes().res, () => { nextCalls++; });
  assert.equal(nextCalls, 1, 'b4 passes through despite b3 saturating');
});

test('no bindingId → middleware no-ops to next', () => {
  const mw = webhookRateLimit({ max: 1, windowMs: 60_000 });
  let nextCalls = 0;
  mw(makeReq(undefined), makeRes().res, () => { nextCalls++; });
  mw(makeReq(undefined), makeRes().res, () => { nextCalls++; });
  mw(makeReq(undefined), makeRes().res, () => { nextCalls++; });
  // Three through; the receiver downstream will 400 on missing params.
  assert.equal(nextCalls, 3);
});

test('window expiry resets the bucket', async () => {
  const mw = webhookRateLimit({ max: 1, windowMs: 50 });
  let nextCalls = 0;
  mw(makeReq('b5'), makeRes().res, () => { nextCalls++; });
  // Now over the cap.
  const over = makeRes();
  mw(makeReq('b5'), over.res, () => { nextCalls++; });
  assert.equal(over.state.status, 429);
  // Wait for window to expire, then expect a fresh allow.
  await new Promise((r) => setTimeout(r, 80));
  mw(makeReq('b5'), makeRes().res, () => { nextCalls++; });
  assert.equal(nextCalls, 2, 'second pass after window-expire goes through');
});
