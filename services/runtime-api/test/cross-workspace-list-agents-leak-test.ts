// Regression test for INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md (§8).
//
// The reported symptom: workspace A's agents list showed workspace B's + C's Oracles.
// Root cause: NatsAgentMessagingGateway.listAgents() built its id set from
// SandboxSessionRepository.findAll() — an UNSCOPED `SELECT * FROM sandbox_sessions`.
// A comment claimed it was "RLS-scoped", but it carries no workspace predicate AND
// runtime-api connects as a BYPASSRLS role, so RLS never fires → every tenant's
// sessions leaked into the list.
//
// This test drives the real gateway.listAgents() under two distinct workspaces with a
// session repository that returns each workspace's own session via findByWorkspace, and
// the WHOLE world via findAll. The fix MUST call findByWorkspace; if it ever regresses to
// findAll, the foreign agent ids reappear and these assertions fail.
//
// Run: pnpm --filter @nomik/runtime-api test:cross-ws-listagents-leak

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NatsAgentMessagingGateway } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';

const WS_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const WS_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const AGENT_A = 'agent-a';
const AGENT_B = 'agent-b';

/** A SandboxSession-shaped row carrying only the fields listAgentsUncached reads. */
function sessionRow(agentId: string, workspaceId: string) {
  return {
    agentId,
    workspaceId,
    containerId: `cid-${agentId}`,
    status: 'active',
    isActive: true,
    lastActivity: new Date(), // recent → never pruned as a dead ghost
  };
}

/** Minimal WorkspaceNats pool — the gateway ctor stores the ref; listAgents() never publishes. */
function fakePool(): any {
  const wsConn = {
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
    jetstream: () => ({ publish: async () => ({ seq: 1, duplicate: false }) }),
    connection: () => ({ publish: () => {} }),
    manager: () => ({}),
  };
  return { get: async () => wsConn };
}

function buildGateway() {
  // Per-workspace partitions (what a correctly-scoped query returns)...
  const byWs: Record<string, ReturnType<typeof sessionRow>[]> = {
    [WS_A]: [sessionRow(AGENT_A, WS_A)],
    [WS_B]: [sessionRow(AGENT_B, WS_B)],
  };
  // ...and the whole world (what the leaky findAll returned — BYPASSRLS makes RLS inert).
  const all = [...byWs[WS_A], ...byWs[WS_B]];

  let findAllCalls = 0;
  const sessionRepository: any = {
    findByWorkspace: async (ws: string) => byWs[ws] ?? [],
    // If the gateway ever regresses to the unscoped path, this fires AND leaks foreign rows.
    findAll: async () => { findAllCalls++; return all; },
  };

  const store: any = { getAlias: () => undefined };
  const db: any = { query: async () => ({ rows: [] }) }; // the "stuck agents" PG probe → none

  const gateway = new NatsAgentMessagingGateway(
    fakePool(),
    sessionRepository,
    store,
    {} as any /* containerService */,
    {} as any /* ptyService */,
    db,
  );
  return { gateway, getFindAllCalls: () => findAllCalls };
}

async function listAgentsFor(gateway: NatsAgentMessagingGateway, ws: string): Promise<string[]> {
  return operatorContext.run({ principalId: 'op', principalName: 'op', workspaceId: ws }, async () => {
    const agents = await gateway.listAgents();
    return agents.map(a => a.id).sort();
  });
}

test('listAgents() returns ONLY the requesting workspace’s own agents (no cross-tenant leak)', async () => {
  const { gateway, getFindAllCalls } = buildGateway();

  const aIds = await listAgentsFor(gateway, WS_A);
  assert.deepEqual(aIds, [AGENT_A], `workspace A must see only its own agent; got ${JSON.stringify(aIds)}`);
  assert.ok(!aIds.includes(AGENT_B), 'workspace A must NOT see workspace B’s agent');

  const bIds = await listAgentsFor(gateway, WS_B);
  assert.deepEqual(bIds, [AGENT_B], `workspace B must see only its own agent; got ${JSON.stringify(bIds)}`);
  assert.ok(!bIds.includes(AGENT_A), 'workspace B must NOT see workspace A’s agent');

  // The unscoped, all-tenant query must never be on the request hot path.
  assert.equal(getFindAllCalls(), 0, 'listAgents() must use findByWorkspace, never the unscoped findAll');
});
