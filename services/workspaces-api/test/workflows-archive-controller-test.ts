#!/usr/bin/env tsx
// Controller-layer contract test for WorkflowsController.archiveWorkflow.
//
// Why this exists: the archive route was admin+humanOnly with NO agent path, so
// the oracle (which creates workflows via the member-floor /proposals route) could
// never retire its own clutter — it hit agent_forbidden on the human-direct route
// and concluded it was stuck. Same incident class as the propose 403 (see
// workflows-propose-controller-test.ts).
//
// The fix made the route member-floor and authorizes via the canonical
// can(db, principal, 'workflows.write', ctx) decision (D8 — the same primitive gate
// knowledge.promote and the oracle surfaces use): an agent is checked against its
// JWT capability set (+ humanOnly + workspace guard) — the oracle holds
// workflows.write, a specialist does not; a human against membership + minRole
// (admin). This test pins that contract — no HTTP, no live PG.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowsController } from '../src/modules/workflows/presentation/WorkflowsController';
import type { PostgresWorkflowRepository } from '../src/modules/workflows/infrastructure/PostgresWorkflowRepository';
import type { WorkflowRunner } from '../src/modules/workflows/infrastructure/WorkflowRunner';
import type { Database } from '@nomik/platform';

// ── stub repo + db + res ─────────────────────────────────────────────────────

interface StubRepo {
  archive: (workspaceId: string, id: string) => Promise<boolean>;
  archiveResult: boolean;                          // what archive() returns (false → already archived / unknown)
  archiveCalledWith?: { workspaceId: string; id: string };
}

function makeStubRepo(): StubRepo {
  const repo: StubRepo = {
    archiveResult: true,
    archive: async (workspaceId: string, id: string) => {
      repo.archiveCalledWith = { workspaceId, id };
      return repo.archiveResult;
    },
  };
  return repo;
}

// Agent authorization (can() agent branch) is pure — capability set carried on the
// principal, no DB round-trip. This db FAILS if touched, proving that invariant.
const agentDb = { query: async () => { throw new Error('agent authz must not hit the DB'); } } as unknown as Database;
// Human authorization (can() human branch) calls getMembership → db.query. Stub the
// role row. NOTE: getMembership has a module-global positive cache keyed by
// (workspaceId, principalId) — human tests use UNIQUE principal ids so a cached role
// never leaks across tests.
function humanDb(role: string | null): Database {
  return { query: async () => ({ rows: role ? [{ role }] : [] }) } as unknown as Database;
}

interface CapturedRes { status: number; json?: unknown; problemType?: string }

function makeRes(): { res: any; captured: CapturedRes } {
  const captured: CapturedRes = { status: 0 };
  const res = {
    setHeader: (_k: string, v: string) => { if (v.includes('problem+json')) captured.problemType = 'problem'; },
    status: (s: number) => { captured.status = s; return res; },
    // Express defaults an unset status to 200 when json() is sent — mirror that so
    // the success path (res.json without res.status) reads as 200, not 0.
    json: (body: unknown) => { captured.json = body; if (captured.status === 0) captured.status = 200; return res; },
  };
  return { res, captured };
}

function makeController(repo: StubRepo, db: Database): WorkflowsController {
  return new WorkflowsController(db, repo as unknown as PostgresWorkflowRepository, (() => null) as unknown as () => WorkflowRunner | null);
}

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const AGENT = '11111111-1111-4111-8111-111111111111';
const WF_ID = 'wf_test';

// JWT capability sets per actor (cf. listCapabilitiesForActor).
const ORACLE_CAPS = ['workflows.read', 'workflows.write', 'workflows.propose', 'workflows.run'];
const SPECIALIST_CAPS = ['workflows.read', 'workflows.propose', 'workflows.run'];

// can() narrows an agent to its pinned workspace — a real agent principal carries it.
const oracle = { id: AGENT, type: 'agent' as const, workspaceId: WORKSPACE, capabilities: ORACLE_CAPS };
const specialist = { id: AGENT, type: 'agent' as const, workspaceId: WORKSPACE, capabilities: SPECIALIST_CAPS };

function code(captured: CapturedRes): string | undefined {
  return (captured.json as { code?: string } | undefined)?.code;
}

// ── auth / shape guards ──────────────────────────────────────────────────────

test('archiveWorkflow: missing principal → 401, no archive', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE } } as any, res);
  assert.equal(captured.status, 401);
  assert.equal(repo.archiveCalledWith, undefined);
});

test('archiveWorkflow: missing ctx → 401', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, principal: oracle } as any, res);
  assert.equal(captured.status, 401);
});

test('archiveWorkflow: missing id → 400', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: {}, ctx: { workspaceId: WORKSPACE }, principal: oracle } as any, res);
  assert.equal(captured.status, 400);
  assert.equal(repo.archiveCalledWith, undefined);
});

// ── agent: capability-gated (oracle yes, specialist no), PURE (no DB) ─────────

test('archiveWorkflow: oracle agent (has workflows.write) → 200, archive called, no DB round-trip', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE }, principal: oracle } as any, res);
  assert.equal(captured.status, 200);
  assert.equal((captured.json as any)?.data?.archived, true);
  assert.deepEqual(repo.archiveCalledWith, { workspaceId: WORKSPACE, id: WF_ID });
});

test('archiveWorkflow: specialist agent (no workflows.write) → 403 capability_missing, no archive', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE }, principal: specialist } as any, res);
  assert.equal(captured.status, 403);
  assert.equal(code(captured), 'capability_missing');
  assert.equal(repo.archiveCalledWith, undefined);
});

test('archiveWorkflow: agent whose JWT predates capability projection (no caps) → 403 capability_missing', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({
    params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT, type: 'agent', workspaceId: WORKSPACE }, // no capabilities claim → fail closed
  } as any, res);
  assert.equal(captured.status, 403);
  assert.equal(code(captured), 'capability_missing');
  assert.equal(repo.archiveCalledWith, undefined);
});

test('archiveWorkflow: agent scoped to a DIFFERENT workspace → 403 (can() workspace guard)', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({
    params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT, type: 'agent', workspaceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', capabilities: ORACLE_CAPS },
  } as any, res);
  assert.equal(captured.status, 403);
  assert.equal(repo.archiveCalledWith, undefined);
});

// ── human: admin floor preserved (via can() → membership + minRole) ──────────

test('archiveWorkflow: human admin → 200', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, humanDb('admin')).archiveWorkflow({
    params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE },
    principal: { id: 'aaaaaaaa-0000-4000-8000-00000000a1', type: 'human' },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.deepEqual(repo.archiveCalledWith, { workspaceId: WORKSPACE, id: WF_ID });
});

test('archiveWorkflow: human owner → 200', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, humanDb('owner')).archiveWorkflow({
    params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE },
    principal: { id: 'aaaaaaaa-0000-4000-8000-00000000a2', type: 'human' },
  } as any, res);
  assert.equal(captured.status, 200);
});

test('archiveWorkflow: human MEMBER (non-admin) → 403 role_insufficient, no archive', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, humanDb('member')).archiveWorkflow({
    params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE },
    principal: { id: 'aaaaaaaa-0000-4000-8000-00000000a3', type: 'human' },
  } as any, res);
  assert.equal(captured.status, 403);
  assert.equal(code(captured), 'role_insufficient');
  assert.equal(repo.archiveCalledWith, undefined);
});

// ── idempotency: re-archiving an already-archived / unknown workflow ──────────

test('archiveWorkflow: archive() returns false (already archived / unknown) → 404', async () => {
  const repo = makeStubRepo();
  repo.archiveResult = false;
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE }, principal: oracle } as any, res);
  assert.equal(captured.status, 404);
  assert.match(String((captured.json as any)?.detail), /already archived/);
});

// ── authorize before existence — an unauthorized caller can't probe a workflow ──

test('archiveWorkflow: unauthorized agent rejected (403) WITHOUT calling the repo', async () => {
  const repo = makeStubRepo();
  repo.archiveResult = false;   // would 404 if it ever reached the repo
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE }, principal: specialist } as any, res);
  assert.equal(captured.status, 403, 'authz fails closed before any repo access');
  assert.equal(repo.archiveCalledWith, undefined);
});

// ── regression — the oracle archive path must never be the prior 403 ─────────

test('regression: the oracle archiving a workflow never sees the prior "no agent path" 403', async () => {
  const repo = makeStubRepo();
  const { res, captured } = makeRes();
  await makeController(repo, agentDb).archiveWorkflow({ params: { id: WF_ID }, ctx: { workspaceId: WORKSPACE }, principal: oracle } as any, res);
  assert.notEqual(captured.status, 403, 'the oracle holds workflows.write — it must not be forbidden');
  assert.equal(captured.status, 200);
});
