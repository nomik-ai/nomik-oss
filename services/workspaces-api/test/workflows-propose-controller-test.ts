#!/usr/bin/env tsx
// Controller-layer contract test for WorkflowsController.proposeWorkflow.
//
// Why this exists: workflowRoutes.ts file-header comment declared
// "workflows.propose  agent — covered via MCP (workflow_propose); HTTP path is
// admin per the human contract" but the implementation NEVER built the
// agent-callable HTTP path — the MCP server proxied to the same admin-gated
// POST /workflows route, so workflow_propose returned 403 "Requires admin" for
// every agent caller. Live operator session: Nomik hit this and (wrongly)
// rationalized it as "my agent token isn't admin-elevated yet, share me the
// PAT directly" — see commit history for the prompt fix.
//
// This test pins the proposeWorkflow controller's CONTRACT — no HTTP, no DB,
// just stub repo + mocked res. Run: pnpm exec tsx --test test/workflows-propose-controller-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowsController } from '../src/modules/workflows/presentation/WorkflowsController';
import type { PostgresWorkflowRepository } from '../src/modules/workflows/infrastructure/PostgresWorkflowRepository';
import type { WorkflowRunner } from '../src/modules/workflows/infrastructure/WorkflowRunner';

// ── stub repo + res ────────────────────────────────────────────────────────

interface StubRepo {
  create: (input: unknown) => Promise<unknown>;
  update: (input: unknown) => Promise<unknown>;
  // proposeWorkflow upserts: getById decides create-vs-update. Default → null (create path).
  getById: (workspaceId: string, id: string) => Promise<unknown>;
  promote: (workspaceId: string, workflowId: string, version: number) => Promise<unknown>;
  getVersion: (workspaceId: string, workflowId: string, version: number) => Promise<unknown>;
  archive: (workspaceId: string, id: string) => Promise<boolean>;
  existing?: unknown;                                  // set to make getById report a hit (update path)
  versionSpec?: unknown;                               // set to control what getVersion returns (money-floor tests)
  lastCreate?: { workspaceId: string; spec: unknown; authorKind: 'agent' | 'human'; authorId: string; approved: boolean };
  lastUpdate?: { workspaceId: string; spec: unknown; authorKind: 'agent' | 'human'; authorId: string; approved: boolean };
  lastPromote?: { workspaceId: string; workflowId: string; version: number };
  lastArchive?: { workspaceId: string; id: string };
}

function makeStubRepo(): StubRepo {
  const repo: StubRepo = {
    getById: async () => repo.existing ?? null,
    create: async (input: any) => {
      repo.lastCreate = input;
      return {
        workflow: { id: input?.spec?.id ?? 'wf-test', currentVersion: 1 },
        version: { version: 1 },
      };
    },
    update: async (input: any) => {
      repo.lastUpdate = input;
      return {
        workflow: { id: input?.spec?.id ?? 'wf-test', currentVersion: 2 },
        version: { version: 2 },
      };
    },
    promote: async (workspaceId: string, workflowId: string, version: number) => {
      repo.lastPromote = { workspaceId, workflowId, version };
      return { id: workflowId, workspaceId, approvedVersion: version };
    },
    // promoteVersion reads the version's spec to enforce the money/destructive floor.
    // Default = the benign VALID_SPEC; money-floor tests set repo.versionSpec.
    getVersion: async (_workspaceId: string, _workflowId: string, version: number) => ({
      spec: repo.versionSpec ?? VALID_SPEC,
      version,
    }),
    archive: async (workspaceId: string, id: string) => {
      repo.lastArchive = { workspaceId, id };
      return true;
    },
  };
  return repo;
}

interface CapturedRes {
  status: number;
  json?: unknown;
  problemType?: string;
}

function makeRes(): { res: any; captured: CapturedRes } {
  const captured: CapturedRes = { status: 0 };
  const res = {
    setHeader: (_k: string, v: string) => { if (v.includes('problem+json')) captured.problemType = 'problem'; },
    status: (s: number) => { captured.status = s; return res; },
    // Mirror Express: a bare res.json() (no preceding .status()) defaults to 200.
    // Several controller methods (archive/promote/reject) use the bare form.
    json: (body: unknown) => { captured.json = body; if (captured.status === 0) captured.status = 200; return res; },
  };
  return { res, captured };
}

// proposeWorkflow now computes `gated` via can(this.db, principal, 'workflows.write').
// The AGENT path is DB-free (capability set on the principal) → agent tests use a db
// that throws if touched (also proving that purity). The HUMAN path calls getMembership
// → pass a role-returning stub.
const throwingDb = { query: async () => { throw new Error('agent authz must not hit the DB'); } };
const membershipDb = (role: string) => ({ query: async () => ({ rows: [{ role }] }) });

function makeController(repo: StubRepo, db: unknown = throwingDb): WorkflowsController {
  // The controller takes (db, workflowRepo, runnerProvider). runner is unused by proposeWorkflow.
  return new WorkflowsController(
    db as any,
    repo as unknown as PostgresWorkflowRepository,
    (() => null) as unknown as () => WorkflowRunner | null,
  );
}

// Match WorkflowSpecSchema exactly — id must be `wf_<slug>`, transform step uses
// `expression` (not `expr`), and `trigger` is required at the spec level.
const VALID_SPEC = {
  id: 'wf_test',
  name: 'Test workflow',
  trigger: { kind: 'manual' },
  steps: [
    { id: 'a', kind: 'transform', expression: '$' },
  ],
};

// A spec that MOVES MONEY — a stripe connector_action. The money/destructive floor
// (CONNECTOR_RISK ∈ AUTONOMY_FLOOR) makes this human-only to approve-live, even for
// an agent holding workflows.write.
const MONEY_SPEC = {
  id: 'wf_money',
  name: 'Charge workflow',
  trigger: { kind: 'manual' },
  steps: [
    { id: 'pay', kind: 'connector_action', connector: 'stripe', action: 'create_charge' },
  ],
};

const WORKSPACE = '00000000-0000-4000-8000-000000000001';
const AGENT_PRINCIPAL_ID = '11111111-1111-4111-8111-111111111111';
const HUMAN_PRINCIPAL_ID = '22222222-2222-4222-8222-222222222222';

// ── contract ───────────────────────────────────────────────────────────────

test('proposeWorkflow: missing principal → 401', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({ body: { spec: VALID_SPEC }, ctx: { workspaceId: WORKSPACE } } as any, res);
  assert.equal(captured.status, 401);
  assert.equal(repo.lastCreate, undefined, 'no repo write when unauthenticated');
});

test('proposeWorkflow: missing ctx (workspace) → 401', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.equal(captured.status, 401);
});

test('proposeWorkflow: agent principal → repo.create called with authorKind=agent + agent principal id', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.ok(repo.lastCreate, 'repo.create invoked');
  assert.equal(repo.lastCreate.authorKind, 'agent');
  assert.equal(repo.lastCreate.authorId, AGENT_PRINCIPAL_ID);
  assert.equal(repo.lastCreate.workspaceId, WORKSPACE);
});

test('proposeWorkflow: human principal → repo.create called with authorKind=human (same controller, switched by principal.type)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo, membershipDb('admin')); // human path: can() → getMembership
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: HUMAN_PRINCIPAL_ID, type: 'human' },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.equal(repo.lastCreate?.authorKind, 'human');
  assert.equal(repo.lastCreate?.authorId, HUMAN_PRINCIPAL_ID);
  assert.equal((captured.json as any)?.data?.gated, false, 'a human admin authors freely (workflows.write minRole)');
});

test('proposeWorkflow: human MEMBER (below admin) → response gated=true (approval card)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo, membershipDb('member'));
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    // distinct principal id from the admin test → avoid the module-global membership cache
    principal: { id: '33333333-3333-4333-8333-333333333333', type: 'human' },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.equal((captured.json as any)?.data?.gated, true, 'a non-admin human still needs approval');
});

// ── `gated` drives whether the MCP layer posts an Approve/Reject card. The oracle
// (workflows.write) must be gated=false so it isn't asked to approve its own work;
// a propose-only specialist stays gated=true. (Operator pain: the agent kept asking
// to approve its own workflow.) ──
test('proposeWorkflow: oracle agent (workflows.write) → response gated=false (no approval card)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo); // agent path is DB-free → throwingDb is never touched
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.equal((captured.json as any)?.data?.gated, false, 'oracle authors freely — no approval gate');
  // Governance gate (migration 194): gated=false → the write is auto-promoted live.
  assert.equal(repo.lastCreate?.approved, true, 'oracle write is approved=true (promoted live)');
});

test('proposeWorkflow: specialist agent (no workflows.write) → response gated=true (approval card)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.propose'] },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.equal((captured.json as any)?.data?.gated, true, 'propose-only specialist still gated');
  // Governance gate (migration 194): gated=true → the version lands PENDING (inert).
  assert.equal(repo.lastCreate?.approved, false, 'specialist write is approved=false (pending until promoted)');
});

test('proposeWorkflow: specialist UPDATE → repo.update with approved=false (prior version stays live)', async () => {
  const repo = makeStubRepo();
  repo.existing = { id: 'wf_test', currentVersion: 1, approvedVersion: 1 }; // getById → update path
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.propose'] },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.equal((captured.json as any)?.data?.mode, 'update');
  assert.equal(repo.lastUpdate?.approved, false, 'a propose-only edit is pending — does NOT go live');
});

test('proposeWorkflow: invalid body (no spec) → 422 invalid-body, no repo write', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: {},
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  // 422 Unprocessable Entity — the repo-wide validation convention (D-C
  // convergence; same contract the teams/workspaces smokes assert).
  assert.equal(captured.status, 422);
  assert.equal(repo.lastCreate, undefined);
});

test('proposeWorkflow: long_running durability is now accepted (gap F — 501 lifted; durable waits suspend)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: { ...VALID_SPEC, durability: 'long_running' } },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.notEqual(captured.status, 501, 'long_running is no longer rejected');
  assert.ok(repo.lastCreate, 'long_running workflow should be created');
});

test('proposeWorkflow: repo throw → 500 workflow-create-failed (error message propagated)', async () => {
  const repo = makeStubRepo();
  repo.create = async () => { throw new Error('PG unique violation: wf_x already exists'); };
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.equal(captured.status, 500);
  const body = captured.json as { detail?: string };
  assert.match(String(body.detail), /PG unique violation/);
});

// ── id is server-assigned — an agent must NOT have to guess the `wf_<slug>` shape ──
// (training incident 2026-05-31: workflow_propose rejected every agent-supplied id.)

test('proposeWorkflow: spec WITHOUT id → 201, create path (server mints the id)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  const { id: _omit, ...noId } = VALID_SPEC;
  await ctrl.proposeWorkflow({
    body: { spec: noId },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.equal(captured.status, 201);
  assert.ok(repo.lastCreate, 'create (not update) invoked when no id supplied');
  assert.equal((captured.json as any)?.data?.mode, 'create');
});

test('proposeWorkflow: spec WITH a known id → 200, update path (new version)', async () => {
  const repo = makeStubRepo();
  repo.existing = { id: 'wf_test', currentVersion: 1 };   // getById reports a hit
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.ok(repo.lastUpdate, 'update invoked when the id already exists');
  assert.equal((captured.json as any)?.data?.mode, 'update');
});

// ── validation errors must be agent-readable, not a raw Zod dump ──
// (the dump made Nomik re-submit the same mistake 41×). A bad trigger
// discriminator returns code=validation_failed + a one-line field hint.

test('proposeWorkflow: bad trigger.kind → 422 validation_failed with a readable hint (no raw JSON array)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: { ...VALID_SPEC, trigger: { kind: 'cron' } } },   // 'cron' is not a valid trigger kind
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  // 422 — the repo-wide validation convention (see the no-spec case above).
  assert.equal(captured.status, 422);
  const body = captured.json as { detail?: string; code?: string };
  assert.equal(body.code, 'validation_failed', 'carries the machine code the MCP layer surfaces as [validation_failed]');
  assert.match(String(body.detail), /trigger/, 'names the offending field');
  assert.match(String(body.detail), /manual|schedule/, 'spells out the allowed discriminator values');
  assert.doesNotMatch(String(body.detail), /^\s*\[/, 'is a hint sentence, not a raw Zod issue array');
  assert.equal(repo.lastCreate, undefined, 'no repo write on invalid spec');
});

// ── regression — the prior "Requires admin" 403 must not be the agent's experience ──

test('regression: agent caller never sees 403 (the prior "Requires admin" symptom) when proposing a valid workflow', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: VALID_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent' },
  } as any, res);
  assert.notEqual(captured.status, 403, 'proposeWorkflow must never reject an agent with 403 — that was the bug this method exists to fix');
  assert.equal(captured.status, 201);
});

// ── Approve (promoteVersion) / Reject (rejectVersion) — governance gate, migration 194 ──
// These back the card.workflow_diff buttons. Authorization mirrors archive EXACTLY:
// can(db, principal, 'workflows.write') — human-admin OR an agent holding the capability.

test('promoteVersion: oracle (workflows.write) → repo.promote(version) + 200', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo); // agent path DB-free
  const { res, captured } = makeRes();
  await ctrl.promoteVersion({
    params: { id: 'wf_test', version: '2' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.deepEqual(repo.lastPromote, { workspaceId: WORKSPACE, workflowId: 'wf_test', version: 2 });
  assert.equal((captured.json as any)?.data?.promoted, true);
});

// ── MONEY FLOOR (D4/D16): the money/destructive floor binds the workflow approve-live
// path. An agent — even the Oracle holding workflows.write — cannot author-and-approve a
// money-moving workflow; it lands pending for a human, and the agent cannot self-promote it.

test('proposeWorkflow: oracle proposes a MONEY workflow → gated=true (pending, NOT live)', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo); // agent path DB-free
  const { res, captured } = makeRes();
  await ctrl.proposeWorkflow({
    body: { spec: MONEY_SPEC },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 201);
  // The money floor forces approved=false even though the Oracle holds workflows.write:
  assert.equal((captured.json as any)?.data?.gated, true, 'money workflow must NOT auto-approve for an agent');
  assert.equal(repo.lastCreate?.approved, false, 'repo.create must receive approved=false (lands pending)');
});

test('promoteVersion: oracle promotes a MONEY workflow → 403 agent_forbidden (human-only)', async () => {
  const repo = makeStubRepo();
  repo.versionSpec = MONEY_SPEC;                 // the pending version moves money
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.promoteVersion({
    params: { id: 'wf_money', version: '1' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 403, 'an agent cannot approve-live a money workflow');
  assert.equal(repo.lastPromote, undefined, 'repo.promote must NOT be called');
});

test('promoteVersion: HUMAN promotes a MONEY workflow → 200 (the human IS the floor)', async () => {
  const repo = makeStubRepo();
  repo.versionSpec = MONEY_SPEC;
  const ctrl = makeController(repo, membershipDb('admin')); // human path hits the membership stub
  const { res, captured } = makeRes();
  await ctrl.promoteVersion({
    params: { id: 'wf_money', version: '1' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: HUMAN_PRINCIPAL_ID, type: 'human', workspaceId: WORKSPACE },
  } as any, res);
  assert.equal(captured.status, 200, 'a human can promote a money workflow');
  assert.equal((captured.json as any)?.data?.promoted, true);
});

test('promoteVersion: specialist (no workflows.write) → 403, no promote', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.promoteVersion({
    params: { id: 'wf_test', version: '2' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.propose'] },
  } as any, res);
  assert.equal(captured.status, 403, 'a propose-only specialist cannot approve its own work');
  assert.equal(repo.lastPromote, undefined, 'no promote on a forbidden caller');
});

test('promoteVersion: bad version param → 400', async () => {
  const repo = makeStubRepo();
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.promoteVersion({
    params: { id: 'wf_test', version: 'abc' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 400);
});

test('rejectVersion: never-approved create (approvedVersion NULL) → archives the inert draft', async () => {
  const repo = makeStubRepo();
  repo.existing = { id: 'wf_test', workspaceId: WORKSPACE, approvedVersion: null };
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.rejectVersion({
    params: { id: 'wf_test', version: '1' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.deepEqual(repo.lastArchive, { workspaceId: WORKSPACE, id: 'wf_test' }, 'a never-approved draft is archived on reject');
  assert.equal((captured.json as any)?.data?.archived, true);
});

test('rejectVersion: pending EDIT to a live workflow → keep-prior, does NOT archive', async () => {
  const repo = makeStubRepo();
  repo.existing = { id: 'wf_test', workspaceId: WORKSPACE, approvedVersion: 1 }; // already live at v1
  const ctrl = makeController(repo);
  const { res, captured } = makeRes();
  await ctrl.rejectVersion({
    params: { id: 'wf_test', version: '2' },
    ctx: { workspaceId: WORKSPACE },
    principal: { id: AGENT_PRINCIPAL_ID, type: 'agent', workspaceId: WORKSPACE, capabilities: ['workflows.write'] },
  } as any, res);
  assert.equal(captured.status, 200);
  assert.equal(repo.lastArchive, undefined, 'rejecting an EDIT must NOT archive the whole live workflow (the old destructive bug)');
  assert.equal((captured.json as any)?.data?.archived, false);
  assert.equal((captured.json as any)?.data?.keptVersion, 1, 'the prior approved version stays live');
});
