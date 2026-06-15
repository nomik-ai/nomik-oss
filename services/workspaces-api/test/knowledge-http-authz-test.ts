#!/usr/bin/env tsx
// ROOT-3a (COGNITIVE-PRIMITIVES-AUDIT.md §2.2) — HTTP-boundary principal binding
// for the knowledge surface.
//
// Agents run with a shell + a readable token (/run/agent/api-token), so the model
// can `curl` workspaces-api directly and bypass the MCP `.strict()` schema that
// pins scope/agentId server-side at the tool layer. This test drives the REAL
// KnowledgeController through stub use-cases (no PG, no HTTP stack) and asserts
// the controller is now the authoritative gate:
//
//   • searchKnowledge: when the principal is an agent, a scope=private search is
//     FORCED to the caller's own agent id — a request that asks for a PEER's id
//     (the read-leak vector) can never reach the peer's rows. A different,
//     explicitly-set agentId is 403 'agent_forbidden' (unless the principal is
//     the Oracle, which may curate any agent's memory).
//   • writeKnowledge: when the principal is an agent, a scope=agent write is
//     FORCED to the caller's own agent id — forging a memory attributed to a peer
//     is 403 'agent_forbidden' (unless Oracle).
//
// Humans / admin tools (principal.type==='human') are unaffected — they may set
// agentId freely (the org-wiki / backoffice curation surface).
//
// Pure unit (deterministic, no Postgres). Run:
//   pnpm --filter @agentworkspace/workspaces-api run test:knowledge-http-authz

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeController } from '../src/modules/knowledge/presentation/KnowledgeController';

const AGENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PRINCIPAL_A = 'pa111111-1111-4111-8111-111111111111';
const WS = '99999999-9999-4999-8999-999999999999';

// An Oracle principal carries oracle-only capabilities (member_context.* are
// actors:['oracle'] in the registry); a specialist agent never does.
const ORACLE_CAPS = ['member_context.update_model', 'knowledge.promote'];
const SPECIALIST_CAPS = ['knowledge.read'];

const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

// ── Stubs ────────────────────────────────────────────────────────────────────
// Each use-case records the args it was actually invoked with so the test can
// assert the controller bound agentId BEFORE the use case ran. The search stub
// returns rows tagged by the (forced) agentId it received, so "did a peer's row
// leak?" reduces to "what agentId did the controller forward?".

function makeStubs() {
  const calls: { search: any[]; write: any[] } = { search: [], write: [] };
  const search = {
    async execute(_ws: string, args: any) {
      calls.search.push(args);
      // Return one row owned by whatever agentId the controller forwarded.
      return [{ item: { id: 'row-1', scope: 'agent', agentId: args.agentId, type: 'memory', body: 'x' }, score: 1 }];
    },
  } as any;
  const write = {
    async execute(_ws: string, _principalId: string | null, input: any) {
      calls.write.push(input);
      return { id: 'written-1', ...input };
    },
  } as any;
  const promote = {} as any;
  const reembed = {} as any;
  // repo carries touchAccessed (S3 fire-and-forget recency bump fired by searchKnowledge).
  const repo = { async touchAccessed() { /* no-op stub */ } } as any;
  const controller = new KnowledgeController(search, write, promote, reembed, repo, logger);
  return { controller, calls };
}

// Minimal Express-ish req/res doubles.
function makeReq(opts: {
  principalType: 'agent' | 'human';
  agentId?: string;          // the caller's OWN agent id; requireRole copies it onto req.principal.agentId (mirrored below)
  capabilities?: string[];
  query?: Record<string, any>;
  body?: Record<string, any>;
}): any {
  const principal =
    opts.principalType === 'agent'
      ? { id: PRINCIPAL_A, type: 'agent', workspaceId: WS, agentId: opts.agentId, capabilities: opts.capabilities ?? [] }
      : { id: PRINCIPAL_A, type: 'human', userId: 'user-1' };
  return {
    path: '/v1/workspaces/' + WS + '/knowledge',
    ctx: { workspaceId: WS },
    principal,
    agent: opts.principalType === 'agent' ? { principalId: PRINCIPAL_A, agentId: opts.agentId, workspaceId: WS, displayName: 'A' } : undefined,
    query: opts.query ?? {},
    body: opts.body ?? {},
    params: {},
  };
}

function makeRes(): any {
  const res: any = { statusCode: 0, body: undefined, headers: {} };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (payload: any) => { res.body = payload; return res; };
  res.setHeader = (k: string, v: string) => { res.headers[k] = v; return res; };
  return res;
}

// ── SEARCH: read-leak vector ───────────────────────────────────────────────────

test('agent search scope=private with NO agentId is forced to the caller (no peer leak)', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, query: { q: 'x', scope: 'private' } });
  const res = makeRes();
  await controller.searchKnowledge(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.search.length, 1, 'search must run');
  assert.equal(calls.search[0].agentId, AGENT_A, 'controller must force the caller-bound agentId');
  // Observable end-state: the returned rows can only be the caller's own.
  const ids = new Set(res.body.data.hits.map((h: any) => h.item.agentId));
  assert.ok(!ids.has(AGENT_B), 'a private search must never surface a peer agent (B) row');
});

test('agent search scope=private claiming a PEER agentId is 403 agent_forbidden', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, query: { q: 'x', scope: 'private', agentId: AGENT_B } });
  const res = makeRes();
  await controller.searchKnowledge(req, res);
  assert.equal(res.statusCode, 403, 'peer-id private search must be rejected, not silently honored');
  assert.equal(res.body?.code, 'agent_forbidden');
  assert.equal(calls.search.length, 0, 'the leaking search must never reach the use case');
});

test('agent search scope=private claiming its OWN agentId is allowed (idempotent)', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, query: { q: 'x', scope: 'private', agentId: AGENT_A } });
  const res = makeRes();
  await controller.searchKnowledge(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.search[0].agentId, AGENT_A);
});

test('ORACLE search scope=private MAY target a peer agentId (curation surface)', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: ORACLE_CAPS, query: { q: 'x', scope: 'private', agentId: AGENT_B } });
  const res = makeRes();
  await controller.searchKnowledge(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.search[0].agentId, AGENT_B, 'oracle may read a specific peer agent on purpose');
});

test('HUMAN search scope=private may target any agentId (org-wiki / backoffice)', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'human', query: { q: 'x', scope: 'private', agentId: AGENT_B } });
  const res = makeRes();
  await controller.searchKnowledge(req, res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.search[0].agentId, AGENT_B);
});

// ── WRITE: forge-as-peer vector ─────────────────────────────────────────────────

test('agent write scope=agent claiming a PEER agentId is 403 agent_forbidden', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, body: { type: 'learning', body: 'forged', scope: 'agent', agentId: AGENT_B } });
  const res = makeRes();
  await controller.writeKnowledge(req, res);
  assert.equal(res.statusCode, 403, 'forging a memory attributed to a peer must be rejected');
  assert.equal(res.body?.code, 'agent_forbidden');
  assert.equal(calls.write.length, 0, 'the forged write must never reach the use case');
});

test('agent write scope=agent with NO agentId is bound to the caller', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, body: { type: 'learning', body: 'mine', scope: 'agent' } });
  const res = makeRes();
  await controller.writeKnowledge(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.write[0].agentId, AGENT_A, 'controller must bind the caller-owned agentId on agent-scope writes');
});

test('agent write scope=agent claiming its OWN agentId is allowed', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: SPECIALIST_CAPS, body: { type: 'learning', body: 'mine', scope: 'agent', agentId: AGENT_A } });
  const res = makeRes();
  await controller.writeKnowledge(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.write[0].agentId, AGENT_A);
});

test('ORACLE write scope=agent MAY attribute to a peer (curation)', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'agent', agentId: AGENT_A, capabilities: ORACLE_CAPS, body: { type: 'learning', body: 'seed', scope: 'agent', agentId: AGENT_B } });
  const res = makeRes();
  await controller.writeKnowledge(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.write[0].agentId, AGENT_B);
});

test('HUMAN write scope=agent may attribute to any agentId', async () => {
  const { controller, calls } = makeStubs();
  const req = makeReq({ principalType: 'human', body: { type: 'learning', body: 'seed', scope: 'agent', agentId: AGENT_B } });
  const res = makeRes();
  await controller.writeKnowledge(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.write[0].agentId, AGENT_B);
});
