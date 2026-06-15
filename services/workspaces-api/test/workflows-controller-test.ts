#!/usr/bin/env tsx
// WS-WORKFLOWS DoD gates — trigger_kind 409 + per-token rate-limit 429.
// Headless: drives WorkflowsController.createRun + the webhookRateLimit middleware
// with stubs + mock req/res (no DB / NATS / HTTP server).
//
// Run: pnpm exec tsx --test test/workflows-controller-test.ts

if (!process.env.PLATFORM_VAULT_KEY) process.env.PLATFORM_VAULT_KEY = Buffer.alloc(32, 0x42).toString('base64');

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import { WorkflowsController } from '../src/modules/workflows/presentation/WorkflowsController';
import { webhookRateLimit } from '../src/modules/connectors/webhookRateLimit';

const WS = '11111111-1111-4111-8111-111111111111';

function mockRes(): Response & { _status: number; _json: unknown } {
  const r: Partial<Response> & { _status: number; _json: unknown } = {
    _status: 0, _json: undefined,
    status(c: number) { (this as { _status: number })._status = c; return this as Response; },
    json(b: unknown) { (this as { _json: unknown })._json = b; return this as Response; },
    setHeader() { return this as unknown as Response; },
  };
  return r as Response & { _status: number; _json: unknown };
}

function controllerWith(triggerKind: string, onRun?: () => void, approvedVersion: number | null = 1) {
  const workflowRepo = {
    // approvedVersion defaults to 1 (live) — governance gate (migration 194); pass
    // null to exercise the not-yet-approved 409.
    getById: async () => ({ id: 'wf_x', workspaceId: WS, triggerKind, name: 'x', currentVersion: 1, approvedVersion }),
  } as never;
  const runner = { createAndStartRun: async () => { onRun?.(); return { runId: 'wfr_1', status: 'pending' as const }; } };
  return new WorkflowsController({} as never, workflowRepo, () => runner as never);
}

function runReq(): Request {
  return { principal: { type: 'human', id: 'u1' }, ctx: { workspaceId: WS }, params: {}, body: { workflowId: 'wf_x' } } as unknown as Request;
}

test('createRun: a webhook-triggered workflow rejects a manual run with 409', async () => {
  let fired = false;
  const res = mockRes();
  await controllerWith('webhook', () => { fired = true; }).createRun(runReq(), res);
  assert.equal(res._status, 409, `expected 409 trigger-kind-mismatch, got ${res._status}`);
  assert.equal(fired, false, 'must not dispatch a run for a non-manual trigger kind');
});

test('createRun: schedule + internal also 409 on a manual run', async () => {
  for (const kind of ['schedule', 'internal']) {
    const res = mockRes();
    await controllerWith(kind).createRun(runReq(), res);
    assert.equal(res._status, 409, `${kind} should 409, got ${res._status}`);
  }
});

test('createRun: a manual workflow dispatches (202)', async () => {
  let fired = false;
  const res = mockRes();
  await controllerWith('manual', () => { fired = true; }).createRun(runReq(), res);
  assert.equal(res._status, 202, `manual run should dispatch (202), got ${res._status}`);
  assert.equal(fired, true);
});

test('createRun: agent_invoked dispatches (202)', async () => {
  const res = mockRes();
  await controllerWith('agent_invoked').createRun(runReq(), res);
  assert.equal(res._status, 202);
});

test('createRun: a not-yet-approved workflow (approved_version NULL) → 409, no dispatch', async () => {
  // Governance gate (migration 194): a propose-only agent's workflow is inert until
  // a human promotes it. A manual run must refuse with a clean 409, not a 500.
  let fired = false;
  const res = mockRes();
  await controllerWith('manual', () => { fired = true; }, null).createRun(runReq(), res);
  assert.equal(res._status, 409, `expected 409 workflow-not-approved, got ${res._status}`);
  // RFC 9457: ApiResponse.problemDetails emits `type` as a full URI
  // (`<base>/problems/<slug>`) — pin the slug, not the configurable base.
  assert.ok(
    String((res._json as { code?: string; type?: string })?.type).endsWith('/problems/workflow-not-approved'),
    `type must be the workflow-not-approved problem URI, got ${(res._json as { type?: string })?.type}`,
  );
  assert.equal(fired, false, 'must not dispatch a run before approval');
});

// ── deleteTrigger — the leaked-secret remediation path ──────────────────────

function controllerForTrigger(opts: { workflowExists: boolean; removed: boolean }) {
  let deleteArgs: { ws: string; wf: string; trig: string } | undefined;
  const workflowRepo = {
    getById: async () => (opts.workflowExists ? { id: 'wf_x', workspaceId: WS, triggerKind: 'webhook', name: 'x' } : null),
    deleteTrigger: async (ws: string, wf: string, trig: string) => { deleteArgs = { ws, wf, trig }; return opts.removed; },
  } as never;
  const ctrl = new WorkflowsController({} as never, workflowRepo, () => null as never);
  return { ctrl, getDeleteArgs: () => deleteArgs };
}

function delReq(params: Record<string, string>): Request {
  return { principal: { type: 'human', id: 'u1' }, ctx: { workspaceId: WS }, params } as unknown as Request;
}

test('deleteTrigger: unauthenticated → 401, no repo write', async () => {
  const { ctrl, getDeleteArgs } = controllerForTrigger({ workflowExists: true, removed: true });
  const res = mockRes();
  await ctrl.deleteTrigger({ params: { id: 'wf_x', triggerId: 'wtr_1' } } as unknown as Request, res);
  assert.equal(res._status, 401);
  assert.equal(getDeleteArgs(), undefined, 'no delete attempted when unauthenticated');
});

test('deleteTrigger: unknown workflow → 404', async () => {
  const { ctrl } = controllerForTrigger({ workflowExists: false, removed: false });
  const res = mockRes();
  await ctrl.deleteTrigger(delReq({ id: 'wf_x', triggerId: 'wtr_1' }), res);
  assert.equal(res._status, 404);
});

test('deleteTrigger: trigger not found → 404 (repo returned no row)', async () => {
  const { ctrl, getDeleteArgs } = controllerForTrigger({ workflowExists: true, removed: false });
  const res = mockRes();
  await ctrl.deleteTrigger(delReq({ id: 'wf_x', triggerId: 'wtr_missing' }), res);
  assert.equal(res._status, 404);
  assert.deepEqual(getDeleteArgs(), { ws: WS, wf: 'wf_x', trig: 'wtr_missing' }, 'scoped delete attempted with the URL ids');
});

test('deleteTrigger: removed → 200 { deleted: true }', async () => {
  const { ctrl } = controllerForTrigger({ workflowExists: true, removed: true });
  const res = mockRes();
  await ctrl.deleteTrigger(delReq({ id: 'wf_x', triggerId: 'wtr_1' }), res);
  assert.equal(res._status, 0, 'res.json sets no explicit status (Express defaults 200)');
  assert.deepEqual((res._json as { data?: unknown }).data, { deleted: true });
});

test('webhookRateLimit: per-token limiter returns 429 above the cap', async () => {
  const mw = webhookRateLimit({ max: 2, windowMs: 60_000, keyOf: (req) => req.params.token });
  const req = { params: { token: 'tok_abc' } } as unknown as Request;
  let nexts = 0;
  const next = () => { nexts += 1; };
  let last = mockRes();
  for (let i = 0; i < 3; i++) { last = mockRes(); mw(req, last as Response, next); }
  assert.equal(nexts, 2, 'first 2 pass through (next called)');
  assert.equal(last._status, 429, `3rd hit should be 429, got ${last._status}`);
});

test('webhookRateLimit: distinct tokens get independent buckets', async () => {
  const mw = webhookRateLimit({ max: 1, windowMs: 60_000, keyOf: (req) => req.params.token });
  let nexts = 0; const next = () => { nexts += 1; };
  mw({ params: { token: 'a' } } as unknown as Request, mockRes() as Response, next);
  mw({ params: { token: 'b' } } as unknown as Request, mockRes() as Response, next);
  assert.equal(nexts, 2, 'different tokens are not throttled against each other');
});
