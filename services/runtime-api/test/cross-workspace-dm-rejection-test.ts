// Regression test for INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md (§7.4 + §8).
//
// Any `:id`-bearing agent route must reject a request whose resolved agent lives in a
// DIFFERENT workspace than the caller — even when the caller knows a valid cross-workspace
// agent id (obtained out-of-band, e.g. from the leaked list this incident is about).
// callerOwnsAgent() resolves the agent's true workspace via AGENT_WORKSPACE_RESOLVER and
// 403s on a mismatch (404 when the agent is unknown).
//
// The caller's workspace comes from `req.ctx.workspaceId` (set by workspaceContext from the
// X-Workspace-Id header) — which is populated for BOTH human and agent callers. (Before
// DEEP-AUDIT-2026-06-15 §1.1 the check read operatorContext instead, which server.ts leaves
// empty for an agent's AGENT_API_TOKEN → the guard short-circuited to "allow" for every agent
// caller, re-opening this very leak for the :id read routes. The mock mirrors the real shape:
// res.req carries ctx.workspaceId.)
//
// Run: pnpm --filter @nomik/runtime-api test:cross-ws-dm-rejection

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentMessagingController } from '../src/presentation/controllers/AgentMessagingController';
import { AGENT_WORKSPACE_RESOLVER } from '../src/config/AgentWorkspaceResolver';

const WS_A = 'aaaaaaaa-0000-0000-0000-000000000001';
const WS_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const AGENT_A = 'agent-a'; // lives in WS_A
const AGENT_B = 'agent-b'; // lives in WS_B
const AGENT_UNKNOWN = 'agent-ghost';

/** Mock Response whose back-ref `req` carries the caller's workspace in ctx — exactly what
 *  requireRole + workspaceContext set in production. callerOwnsAgent reads res.req.ctx. */
function fakeRes(callerWs: string) {
  const captured: { statusCode: number; body: any } = { statusCode: 200, body: undefined };
  const res: any = {
    req: { path: '/api/sandbox/agents/_/conversations', ctx: { workspaceId: callerWs } },
    status(code: number) { captured.statusCode = code; return this; },
    json(body: any) { captured.body = body; return this; },
    setHeader() { /* no-op */ },
  };
  return { res, captured };
}

function buildController() {
  const app: any = {
    isReady: () => true,
    listConversations: async () => [],
    sendToAgent: async () => undefined,
  };
  const logger: any = { error: () => {}, warn: () => {}, info: () => {}, debug: () => {} };
  return new AgentMessagingController(app, logger);
}

test('cross-workspace agent access is rejected with 403 (GET conversations + POST message)', async () => {
  AGENT_WORKSPACE_RESOLVER.set(AGENT_A, WS_A);
  AGENT_WORKSPACE_RESOLVER.set(AGENT_B, WS_B);
  const controller = buildController();

  // GET /agents/:id/conversations — caller in WS_A asks about WS_B's agent.
  {
    const { res, captured } = fakeRes(WS_A);
    await controller.getAgentConversations({ params: { id: AGENT_B } } as any, res);
    assert.equal(captured.statusCode, 403, 'cross-workspace GET conversations must be 403');
  }

  // POST /agents/:id/messages — caller in WS_A DMs WS_B's agent.
  {
    const { res, captured } = fakeRes(WS_A);
    await controller.sendMessage({ params: { id: AGENT_B }, body: { content: 'hi' } } as any, res);
    assert.equal(captured.statusCode, 403, 'cross-workspace POST message must be 403');
  }
});

test('same-workspace agent access is allowed (200)', async () => {
  AGENT_WORKSPACE_RESOLVER.set(AGENT_A, WS_A);
  const controller = buildController();

  const { res, captured } = fakeRes(WS_A);
  await controller.getAgentConversations({ params: { id: AGENT_A } } as any, res);
  assert.equal(captured.statusCode, 200, 'own-workspace GET conversations must succeed');
});

test('unknown agent id is 404, not a silent success', async () => {
  const controller = buildController();
  const { res, captured } = fakeRes(WS_A);
  await controller.getAgentConversations({ params: { id: AGENT_UNKNOWN } } as any, res);
  assert.equal(captured.statusCode, 404, 'unknown agent must be 404');
});
