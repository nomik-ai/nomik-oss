#!/usr/bin/env -S npx tsx --test
// agents-api external-agent START provisioning gate (next-UX P4 frame 22, slice A3b). Starting an
// engine='external' agent resolves its brain endpoint from the binding (the mig-031 SECDEF, via
// repo.resolveExternalEndpoint) and hands it to runtime-api as externalAgentEndpoint. This locks the
// fail-closed contract against fakes (no DB / no runtime):
//   - resolves → createSession is called WITH externalAgentEndpoint
//   - binding inactive/cross-workspace (resolve → null) → THROWS, no session provisioned
//   - external agent with no externalBindingId → THROWS
//   - a normal (non-external) agent → no resolution, no externalAgentEndpoint on the call
// Usage: pnpm --filter @agentworkspace/agents-api run test:start-external-agent

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/domain/entities/Agent';
import { AgentRepository } from '../src/domain/repositories/AgentRepository';
import { RuntimeApiClient } from '../src/infrastructure/http/RuntimeApiClient';
import { StartAgentUseCase } from '../src/application/usecases/StartAgentUseCase';

const OWNER = 'owner-1';
const WS = '11111111-2222-3333-4444-555555555555';
const BINDING = '99999999-8888-7777-6666-555555555555';
const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function agent(extra: Record<string, unknown>): Agent {
  return new Agent({ name: 'Ext', ownerId: OWNER, workspaceId: WS, status: 'active', ...extra } as any);
}

// Fake repo: serves the agent, resolves the endpoint to a configured value, records the persisted row.
function repoFor(a: Agent, endpoint: string | null) {
  return {
    async findById() { return a; },
    async resolveExternalEndpoint() { return endpoint; },
    async update(x: Agent) { return x; },
  } as unknown as AgentRepository;
}

// Fake runtime client: captures the createSession params, returns a session.
function runtimeCapture() {
  const calls: any[] = [];
  const runtime = {
    async createSession(params: any) { calls.push(params); return { sessionId: 'sess-1', containerId: 'cont-1' }; },
  } as unknown as RuntimeApiClient;
  return { runtime, calls };
}

const req = { agentId: 'a1', ownerId: OWNER as any, requestedBy: { type: 'human', userId: OWNER } as any, workspaceId: WS };

test('external agent with an active binding → createSession carries externalAgentEndpoint', async () => {
  const a = agent({ engine: 'external', externalBindingId: BINDING });
  const { runtime, calls } = runtimeCapture();
  await new StartAgentUseCase(repoFor(a, 'https://brain.example.com/v1'), runtime, noopLogger).execute(req as any);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].externalAgentEndpoint, 'https://brain.example.com/v1');
  assert.equal(calls[0].engine, 'external');
});

test('external agent whose binding is inactive/cross-workspace (resolve → null) FAILS CLOSED', async () => {
  const a = agent({ engine: 'external', externalBindingId: BINDING });
  const { runtime, calls } = runtimeCapture();
  await assert.rejects(
    () => new StartAgentUseCase(repoFor(a, null), runtime, noopLogger).execute(req as any),
    /not active or not reachable/,
  );
  assert.equal(calls.length, 0); // never provisioned
});

test('external agent with no externalBindingId FAILS CLOSED', async () => {
  const a = agent({ engine: 'external' });
  const { runtime, calls } = runtimeCapture();
  await assert.rejects(
    () => new StartAgentUseCase(repoFor(a, 'https://brain.example.com').valueOf() as any, runtime, noopLogger).execute(req as any),
    /missing binding or workspace context/,
  );
  assert.equal(calls.length, 0);
});

test('a normal (non-external) agent provisions with NO externalAgentEndpoint', async () => {
  const a = agent({ engine: 'claude', model: 'claude-sonnet-4-6' });
  const { runtime, calls } = runtimeCapture();
  await new StartAgentUseCase(repoFor(a, null), runtime, noopLogger).execute(req as any);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].externalAgentEndpoint, undefined);
});
