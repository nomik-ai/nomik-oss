#!/usr/bin/env node
// Phase A — pure middleware contract tests (docs/specs/IDENTITY-UNIFICATION.md §5.1).
// requireRole's DB-backed paths are covered by test:authz against real PG;
// THIS file covers the DB-free middleware contract:
//
//   - requireHuman()   — 403 agents with code=agent_forbidden; passes humans
//   - primitiveTag()   — runtime no-op (statically scannable in P-C)
//   - getPrincipalDisplay() — typed accessor; returns id+displayName+email+type for audit
//
// Run: node --test test/identity-middleware-pure-test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  requireHuman,
  primitiveTag,
  getPrincipalDisplay,
} from '@nomik/platform';

// Drive an Express-shaped middleware to completion. Resolves with
// { nextCalled, status?, body? } so assertions can inspect the rejection envelope.
function run(mw, req) {
  return new Promise((resolve) => {
    let status = 200;
    let body = null;
    const res = {
      setHeader() {},
      status(c) { status = c; return this; },
      json(b) { body = b; resolve({ nextCalled: false, status, body }); },
    };
    mw(req, res, () => resolve({ nextCalled: true, status, body }));
  });
}

// ── requireHuman ──────────────────────────────────────────────────────────────

test('requireHuman: passes a human principal', async () => {
  const req = {
    path: '/v1/workspaces/x/connectors',
    principal: { id: 'p-human', type: 'human', userId: 'u-1' },
  };
  const out = await run(requireHuman(), req);
  assert.equal(out.nextCalled, true);
  assert.equal(out.status, 200);
});

test('requireHuman: 403s an agent principal with code=agent_forbidden', async () => {
  const req = {
    path: '/v1/workspaces/x/connectors/oauth/start',
    principal: { id: 'p-agent', type: 'agent', workspaceId: 'ws-1' },
  };
  const out = await run(requireHuman(), req);
  assert.equal(out.nextCalled, false);
  assert.equal(out.status, 403);
  assert.equal(out.body.code, 'agent_forbidden');
  assert.match(out.body.detail, /restricted to human operators/i);
});

test('requireHuman: missing principal → 401 (programmer error: requireRole not mounted first)', async () => {
  const req = { path: '/v1/foo' };
  const out = await run(requireHuman(), req);
  assert.equal(out.nextCalled, false);
  assert.equal(out.status, 401);
  assert.equal(out.body.code, 'auth_required');
});

// ── primitiveTag ──────────────────────────────────────────────────────────────

test('primitiveTag: is a runtime no-op (purely declarative for the CI gate)', async () => {
  const req = { path: '/v1/foo' };
  const out = await run(primitiveTag('credential.grant'), req);
  assert.equal(out.nextCalled, true, 'must call next() unconditionally');
  assert.equal(out.status, 200);
});

test('primitiveTag: builder returns a fresh middleware per call (no shared state)', () => {
  const a = primitiveTag('credential.grant');
  const b = primitiveTag('billing.manage');
  assert.notEqual(a, b);
});

// ── getPrincipalDisplay ───────────────────────────────────────────────────────

test('getPrincipalDisplay: returns id+displayName+email+type for a human', () => {
  const req = {
    principal: { id: 'p-1', type: 'human', userId: 'u-1' },
    user: { id: 'u-1', email: 'a@b', displayName: 'Alice' },
  };
  const d = getPrincipalDisplay(req);
  assert.deepEqual(d, { id: 'p-1', displayName: 'Alice', email: 'a@b', type: 'human' });
});

test('getPrincipalDisplay: returns id+displayName+type for an agent (no email)', () => {
  const req = {
    principal: { id: 'p-2', type: 'agent', workspaceId: 'ws-1' },
    agent: { principalId: 'p-2', displayName: 'Nomik', workspaceId: 'ws-1' },
  };
  const d = getPrincipalDisplay(req);
  assert.deepEqual(d, { id: 'p-2', displayName: 'Nomik', type: 'agent' });
  assert.equal(d.email, undefined, 'agents have no email');
});

test('getPrincipalDisplay: throws on missing principal', () => {
  assert.throws(() => getPrincipalDisplay({}), /requireRole/);
});
