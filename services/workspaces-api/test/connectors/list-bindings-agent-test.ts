#!/usr/bin/env tsx
// Controller-layer contract test for ConnectorsController.listBindings — pins the agent-callable
// invariant. Lives at services/workspaces-api/test/connectors/ alongside the other connector tests
// so it picks up the existing test:connectors-* CI script style.
//
// Why this exists: per platform/auth/index.ts:182-184 the auth layer intentionally does NOT set
// `req.user` for agent tokens (agents have no userId/email). Every controller that gates on
// `if (!req.user)` 401s every agent caller. listBindings + listConnectorActions had this gate, so
// the MCP server's loadConnectorActions (which calls GET /connectors/:kind/actions to register
// dynamic <kind>.<action> tools) silently 401'd every session — NO workspace's agents ever saw
// dynamic connector tools, regardless of how many integrations they connected. The bug masked
// itself as "the OAuth never propagated" — see commit history for the Oracle incident.
//
// This test pins listBindings's contract — accepts req.principal (both human + agent), rejects
// when principal/ctx missing, projects the binding list. No HTTP, no DB.
//
// Run: pnpm exec tsx --test test/connectors/list-bindings-agent-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectorsController } from '../../src/modules/connectors/ConnectorsController';

// ── stubs ──────────────────────────────────────────────────────────────────

interface StubRepo {
  listForWorkspace: () => Promise<Array<unknown>>;
}

function makeStubRepo(bindings: Array<unknown>): StubRepo {
  return { listForWorkspace: async () => bindings };
}

interface CapturedRes {
  status: number;
  json?: unknown;
  problem?: boolean;
}

function makeRes(): { res: any; captured: CapturedRes } {
  const captured: CapturedRes = { status: 200 };
  const res = {
    setHeader: (_k: string, v: string) => { if (v.includes('problem+json')) captured.problem = true; },
    status: (s: number) => { captured.status = s; return res; },
    json: (body: unknown) => { captured.json = body; return res; },
  };
  return { res, captured };
}

function makeController(repo: StubRepo): ConnectorsController {
  // ConnectorsController ctor: (db, connectorRepo, automationRepo, audit?). Only connectorRepo
  // is exercised by listBindings; the rest are typed-any stubs.
  return new ConnectorsController({} as any, repo as any, {} as any);
}

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const AGENT_PRINCIPAL = { id: '11111111-1111-4111-8111-111111111111', type: 'agent' as const };
const HUMAN_PRINCIPAL = { id: '22222222-2222-4222-8222-222222222222', type: 'human' as const };

const FIXTURE_BINDINGS = [
  { id: 'b1', workspace_id: WORKSPACE, kind: 'github', status: 'active',  auth_mode: 'oauth' },
  { id: 'b2', workspace_id: WORKSPACE, kind: 'slack',  status: 'pending', auth_mode: 'oauth' },
  { id: 'b3', workspace_id: WORKSPACE, kind: 'github', status: 'revoked', auth_mode: 'oauth' },
];

// ── contract ───────────────────────────────────────────────────────────────

test('listBindings: agent principal → 200, returns full binding list', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    query: {},
  } as any, res);
  assert.equal(captured.status, 200);
  const body = captured.json as { data?: { bindings: unknown[] } };
  assert.equal(body.data?.bindings.length, 3);
});

test('listBindings: human principal → 200 (same code path, switched only by principal.type)', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({
    principal: HUMAN_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    query: {},
  } as any, res);
  assert.equal(captured.status, 200);
});

test('listBindings: missing principal → 401 (no leak to unauthenticated callers)', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({ ctx: { workspaceId: WORKSPACE }, query: {} } as any, res);
  assert.equal(captured.status, 401);
  assert.equal((captured.json as { code?: string }).code, 'auth_required');
});

test('listBindings: missing ctx → 401', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({ principal: AGENT_PRINCIPAL, query: {} } as any, res);
  assert.equal(captured.status, 401);
});

test('listBindings: ?status=active filter narrows the result', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    query: { status: 'active' },
  } as any, res);
  assert.equal(captured.status, 200);
  const body = captured.json as { data?: { bindings: Array<{ status: string }> } };
  assert.equal(body.data?.bindings.length, 1);
  assert.equal(body.data?.bindings[0]!.status, 'active');
});

test('listBindings: ?status=bogus → 400 invalid-status (catches typos at the API boundary)', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    query: { status: 'bogus' },
  } as any, res);
  assert.equal(captured.status, 400);
});

// ── regression — the prior silent-401 mode for agents must not return ───────

test('regression: agent caller never sees 401 on a valid request (the prior silent-401 was the bug this fix exists to close)', async () => {
  const ctrl = makeController(makeStubRepo(FIXTURE_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    query: {},
  } as any, res);
  assert.notEqual(captured.status, 401, 'listBindings must accept agent principals — the prior req.user-only gate silently 401\'d every agent caller and broke the MCP hot-load');
});

// ── CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-12 — agent list owner-redaction ──────
// An agent's boot fetch (this endpoint) builds its tool surface. A personal binding's KIND must
// survive (so `<kind>_action` registers and dispatch can resolve it by the trusted waker), but the
// OWNER + account must be redacted so a (prompt-injected) agent can't enumerate which colleagues
// connected personal accounts. Humans see the full, unredacted list.

const REDACTION_BINDINGS = [
  // Workspace-shared (boundPrincipalId null) — passes through untouched.
  { id: 'ws1', workspaceId: WORKSPACE, kind: 'notion', status: 'active', authMode: 'oauth',
    boundPrincipalId: null, installedFor: null, createdByPrincipalId: 'owner-prin', label: null },
  // Personal to Alice — owner-identifying fields must be stripped for an agent.
  { id: 'p1', workspaceId: WORKSPACE, kind: 'google_workspace', status: 'active', authMode: 'oauth',
    boundPrincipalId: 'alice-prin', installedFor: { principal: { id: 'alice-prin', email: 'alice@firm.fr' } },
    createdByPrincipalId: 'alice-prin', label: 'firm mailbox' },
];

test('listBindings: AGENT caller → personal binding OWNER is redacted, KIND survives (D-CPBH-12)', async () => {
  const ctrl = makeController(makeStubRepo(REDACTION_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({ principal: AGENT_PRINCIPAL, ctx: { workspaceId: WORKSPACE }, query: {} } as any, res);
  assert.equal(captured.status, 200);
  const bindings = (captured.json as { data: { bindings: any[] } }).data.bindings;
  const personal = bindings.find((b) => b.kind === 'google_workspace');
  assert.ok(personal, 'the personal kind still appears (so the <kind>_action tool registers)');
  assert.equal(personal.boundPrincipalId, null, 'owner principal redacted');
  assert.equal(personal.installedFor, null, 'installed_for (account email) redacted');
  assert.equal(personal.createdByPrincipalId, '', 'creator (= owner) redacted');
  assert.equal(personal.label, null, 'label (may name the account) redacted');
  assert.equal(personal.status, 'active', 'status survives');
  const ws = bindings.find((b) => b.kind === 'notion');
  assert.equal(ws.createdByPrincipalId, 'owner-prin', 'workspace-shared binding is untouched');
});

test('listBindings: HUMAN caller → full unredacted list (owner + account visible)', async () => {
  const ctrl = makeController(makeStubRepo(REDACTION_BINDINGS));
  const { res, captured } = makeRes();
  await ctrl.listBindings({ principal: HUMAN_PRINCIPAL, ctx: { workspaceId: WORKSPACE }, query: {} } as any, res);
  const bindings = (captured.json as { data: { bindings: any[] } }).data.bindings;
  const personal = bindings.find((b) => b.kind === 'google_workspace');
  assert.equal(personal.boundPrincipalId, 'alice-prin', 'a human sees the owner (admin view / their own /me surface)');
  assert.ok(personal.installedFor, 'a human sees installed_for');
});

// ── listAutomations — same gate pattern, same fix ──────────────────────────

test('listAutomations: agent principal → 200 (read-only, agent-callable since it lists workspace-level rules)', async () => {
  // The controller's automationRepo is a separate stub field — substituted directly because
  // the production ctor (db, connectorRepo, automationRepo, audit?) takes it third.
  const automationRepo = { listForWorkspace: async () => [{ id: 'a1', kind: 'github', enabled: true }] };
  const ctrl = new ConnectorsController({} as any, {} as any, automationRepo as any);
  const { res, captured } = makeRes();
  await ctrl.listAutomations({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
  } as any, res);
  assert.equal(captured.status, 200);
  const body = captured.json as { data?: { automations: unknown[] } };
  assert.equal(body.data?.automations.length, 1);
});

test('listAutomations: missing principal → 401', async () => {
  const automationRepo = { listForWorkspace: async () => [] };
  const ctrl = new ConnectorsController({} as any, {} as any, automationRepo as any);
  const { res, captured } = makeRes();
  await ctrl.listAutomations({ ctx: { workspaceId: WORKSPACE } } as any, res);
  assert.equal(captured.status, 401);
});

// ── dispatchAction — THE critical endpoint dynamic connector tools call ────

test('dispatchAction: agent caller gets PAST the auth gate (was the silent-401 that killed every dynamic-tool invocation)', async () => {
  // We can't easily run dispatchConnectorAction here without a real DB + binding row, but
  // we CAN assert the gate no longer rejects agents at line 944 — failures past that point
  // raise (binding-not-found / action-not-found / etc.) instead of 401-unauthenticated.
  const ctrl = new ConnectorsController({} as any, {} as any, {} as any);
  const { res, captured } = makeRes();
  await ctrl.dispatchAction({
    principal: AGENT_PRINCIPAL,
    ctx: { workspaceId: WORKSPACE },
    params: { bindingId: 'does-not-matter-401-test', actionName: 'noop' },
    body: {},
  } as any, res).catch(() => { /* downstream throw is OK — what we're pinning is the gate */ });
  assert.notEqual(captured.status, 401, 'dispatchAction must accept agent principals — without this fix, every dynamic connector tool call (github.*, slack.*, ...) silently 401\'d');
});

test('dispatchAction: missing principal → 401 (still gates unauthenticated callers)', async () => {
  const ctrl = new ConnectorsController({} as any, {} as any, {} as any);
  const { res, captured } = makeRes();
  await ctrl.dispatchAction({
    ctx: { workspaceId: WORKSPACE },
    params: { bindingId: 'b1', actionName: 'noop' },
    body: {},
  } as any, res).catch(() => {});
  assert.equal(captured.status, 401);
});
