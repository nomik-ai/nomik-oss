#!/usr/bin/env -S npx tsx --test
// agents-api lifecycle use-case gate (next-UX P4, gap 3.1) — rest / wake / retire.
//
// Deterministic UNIT coverage of the three new transition use cases against fakes
// (no Postgres, no runtime-api) — the companion HTTP smoke (test:agents-state)
// proves the route+RLS plumbing; this proves the use-case logic in isolation:
//
//   - rest()    flips active → resting and persists
//   - wake()    flips resting → active and persists
//   - wake()    on an 'error'-state agent throws (domain rule) — must NOT persist
//   - retire()  terminates live sessions, then marks 'retired' + clears session/container
//   - retire()  tolerates a runtime teardown failure (best-effort) and still retires
//   - not-found id → AgentNotFoundError for each
//
// Usage: pnpm --filter @agentworkspace/agents-api run test:agent-lifecycle

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Agent, AgentId, UserId } from '../src/domain/entities/Agent';
import { AgentRepository } from '../src/domain/repositories/AgentRepository';
import { RuntimeApiClient } from '../src/infrastructure/http/RuntimeApiClient';
import { RestAgentUseCase } from '../src/application/usecases/RestAgentUseCase';
import { WakeAgentUseCase } from '../src/application/usecases/WakeAgentUseCase';
import { RetireAgentUseCase } from '../src/application/usecases/RetireAgentUseCase';
import { AgentNotFoundError } from '../src/application/usecases/AgentErrors';

const OWNER = 'owner-1' as UserId;
const WS = '11111111-2222-3333-4444-555555555555';

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function makeAgent(status: Agent['status'], extra: Record<string, unknown> = {}): Agent {
  return new Agent({
    name: 'Lifecycle Test',
    ownerId: OWNER,
    workspaceId: WS,
    status,
    ...extra,
  } as any);
}

// Fake repo: serves a single agent by id, records the persisted instance.
function makeRepo(agent: Agent | null) {
  let saved: Agent | null = null;
  const repo = {
    async findById(id: string) {
      return agent && agent.id === id ? agent : null;
    },
    async update(a: Agent) {
      saved = a;
      return a;
    },
  } as unknown as AgentRepository;
  return { repo, saved: () => saved };
}

// Fake runtime client: records calls, optionally throws to simulate a stuck teardown.
function makeRuntime(opts: { throws?: boolean } = {}) {
  const calls: string[] = [];
  const runtime = {
    async terminateAllSessionsForAgent(id: string) {
      calls.push(id);
      if (opts.throws) throw new Error('runtime unreachable');
      return { terminated: [`sess-${id}`], count: 1 };
    },
  } as unknown as RuntimeApiClient;
  return { runtime, calls };
}

test('rest() flips active → resting and persists', async () => {
  const agent = makeAgent('active');
  const { repo, saved } = makeRepo(agent);
  const out = await new RestAgentUseCase(repo, noopLogger).execute({ agentId: agent.id, ownerId: OWNER });
  assert.equal(out.status, 'resting');
  assert.equal(saved()?.id, agent.id);
  assert.equal(saved()?.status, 'resting');
});

test('wake() flips resting → active and persists', async () => {
  const agent = makeAgent('resting');
  const { repo, saved } = makeRepo(agent);
  const out = await new WakeAgentUseCase(repo, noopLogger).execute({ agentId: agent.id, ownerId: OWNER });
  assert.equal(out.status, 'active');
  assert.equal(saved()?.status, 'active');
});

test('wake() on error-state agent throws and does NOT persist', async () => {
  const agent = makeAgent('error');
  const { repo, saved } = makeRepo(agent);
  await assert.rejects(
    () => new WakeAgentUseCase(repo, noopLogger).execute({ agentId: agent.id, ownerId: OWNER }),
    /Cannot wake agent in error state/,
  );
  assert.equal(saved(), null); // never reached repo.update
});

test('retire() terminates sessions then marks retired + clears runtime link', async () => {
  const agent = makeAgent('active', { runtimeSessionId: 'sess-x', runtimeContainerId: 'cont-x' });
  const { repo, saved } = makeRepo(agent);
  const { runtime, calls } = makeRuntime();
  const out = await new RetireAgentUseCase(repo, runtime, noopLogger).execute({ agentId: agent.id, ownerId: OWNER });
  assert.deepEqual(calls, [agent.id]); // teardown attempted
  assert.equal(out.status, 'retired');
  assert.equal(out.runtimeSessionId, null);
  assert.equal(out.runtimeContainerId, null);
  assert.equal(saved()?.status, 'retired');
});

test('retire() tolerates a runtime teardown failure and still retires', async () => {
  const agent = makeAgent('active', { runtimeSessionId: 'sess-x' });
  const { repo, saved } = makeRepo(agent);
  const { runtime, calls } = makeRuntime({ throws: true });
  const out = await new RetireAgentUseCase(repo, runtime, noopLogger).execute({ agentId: agent.id, ownerId: OWNER });
  assert.deepEqual(calls, [agent.id]);
  assert.equal(out.status, 'retired'); // best-effort: failure did not block retirement
  assert.equal(saved()?.status, 'retired');
});

test('not-found id → AgentNotFoundError (rest / wake / retire)', async () => {
  const { repo } = makeRepo(null);
  const { runtime } = makeRuntime();
  const missing = 'no-such-agent' as AgentId;
  await assert.rejects(() => new RestAgentUseCase(repo, noopLogger).execute({ agentId: missing, ownerId: OWNER }), AgentNotFoundError);
  await assert.rejects(() => new WakeAgentUseCase(repo, noopLogger).execute({ agentId: missing, ownerId: OWNER }), AgentNotFoundError);
  await assert.rejects(() => new RetireAgentUseCase(repo, runtime, noopLogger).execute({ agentId: missing, ownerId: OWNER }), AgentNotFoundError);
});
