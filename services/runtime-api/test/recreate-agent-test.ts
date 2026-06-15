#!/usr/bin/env tsx
// Unit tests — RecreateAgentUseCase make-before-break + drain-replace orchestration
// (docs/specs/AGENT-RUNTIME/AGENT-GRACEFUL-LIFECYCLE.md §8). Fakes every injected dependency so the
// tests run pure (no Docker, no NATS, no PG). Locks the load-bearing invariants:
//   • make-before-break: create NEW gated → prove ready → drain+teardown OLD → activate NEW
//     (the new container's readiness is checked BEFORE the old is ever stopped → no two pullers,
//      and `drain` is NOT broadcast — that would drain the new gated worker too).
//   • rollback: a NEW that never becomes ready is removed; the OLD is never touched (stays serving).
//   • drain-replace: wipe/fresh/purge OR no running peer → graceful `drain` + teardown + create.
//
// Run:  RECREATE_READY_DEADLINE_MS=500 RECREATE_READY_POLL_MS=40 pnpm exec tsx --test test/recreate-agent-test.ts
//   (the env is also set at the top of this file so a bare run is fast.)

process.env.RECREATE_READY_DEADLINE_MS = '500';
process.env.RECREATE_READY_POLL_MS = '40';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CreateSessionResponse } from '../src/application/usecases/CreateSession/CreateSessionResponse';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';
import { AGENT_WORKSPACE_RESOLVER } from '../src/config/AgentWorkspaceResolver';

// require (CJS) AFTER the env above is set so the module's READY_DEADLINE_MS/READY_POLL_MS read the
// fast test values (top-level await is unavailable in the CJS test output).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { RecreateAgentUseCase } = require('../src/application/usecases/RecreateAgent/RecreateAgentUseCase') as typeof import('../src/application/usecases/RecreateAgent/RecreateAgentUseCase');

const WS = '00000000-0000-0000-0000-000000000001';
const AGENT = '00000000-0000-0000-0000-0000000000aa';
const OP = { principalId: 'usr-op', principalName: 'Operator', workspaceId: WS };

function session(id: string, containerId: string, sandboxId: string): any {
  return { id: { value: id }, containerId, sandboxId, ptyId: undefined };
}

class FakeRepo {
  sessions: any[] = [];
  deleted: string[] = [];
  async findByAgentId() { return this.sessions; }
  async findBySandboxId(sid: string) { return this.sessions.filter((s) => s.sandboxId === sid); }
  async delete(id: any) { this.deleted.push(id?.value ?? id); }
}

class FakeContainers {
  log: string[] = [];
  running = new Set<string>();
  readyAfterPolls = 0;       // execCapture returns exit 0 once polls EXCEED this (0 = ready on first poll)
  private polls = 0;
  async isContainerRunning(id: string) { return this.running.has(id); }
  async stopContainer(id: string, t?: number) { this.log.push(`stop:${id}:${t}`); this.running.delete(id); }
  async removeContainer(id: string) { this.log.push(`remove:${id}`); }
  async executeCommand(id: string, cmd: string[]) { this.log.push(`run:${id}:${cmd.join(' ')}`); }
  async execCapture(id: string, cmd: string[]) {
    this.polls++;
    this.log.push(`exec:${id}:${cmd.join(' ')}`);
    return { stdout: Buffer.from(''), stderr: Buffer.from(''), exitCode: this.polls > this.readyAfterPolls ? 0 : 1 };
  }
}

class FakePty { killed: string[] = []; async killPty(id: string) { this.killed.push(id); } }

class FakeMessaging {
  controls: Array<[string, string]> = [];
  aliases: string[] = [];
  async control(agentId: string, action: string) { this.controls.push([agentId, action]); }
  setAlias(_agentId: string, alias: string) { this.aliases.push(alias); }
  async purgeAgentChat() { /* */ }
}

// Fake CreateSessionUseCase that records its input + (like the real one) persists the new session row.
function fakeCreate(repo: FakeRepo, newContainerId: string, newSandboxId: string, opts?: { fail?: boolean; onInput?: (i: any) => void }) {
  return {
    execute: async (input: any) => {
      opts?.onInput?.(input);
      if (opts?.fail) return CreateSessionResponse.internalError('create failed');
      repo.sessions.push(session('sess-new', newContainerId, newSandboxId));
      return CreateSessionResponse.success({
        sessionId: 'sess-new', agentId: input.agentId, sandboxId: newSandboxId, status: 'active',
        containerId: newContainerId, configuration: {}, createdAt: new Date().toISOString(),
        websocketUrl: '', connectionInfo: { maxConnections: 1, currentConnections: 0, timeoutMinutes: 30 }, message: 'ok',
      } as any);
    },
  } as any;
}

function build(repo: FakeRepo, containers: FakeContainers, pty: FakePty, msg: FakeMessaging, create: any) {
  return new (RecreateAgentUseCase as any)(repo, containers, pty, create, msg);
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  AGENT_WORKSPACE_RESOLVER.set(AGENT, WS);
  return operatorContext.run(OP, fn);
}

const baseInput = { agentId: AGENT, persona: { role: 'engineer' }, model: 'claude-sonnet-4-6' };

test('make-before-break: new boots gated + proven ready BEFORE old is drained, then activate', async () => {
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); containers.running.add('old-c'); containers.readyAfterPolls = 0;
  const pty = new FakePty(); const msg = new FakeMessaging();
  let createInput: any;
  const create = fakeCreate(repo, 'new-c', 'new-sb', { onInput: (i) => { createInput = i; } });

  const uc = build(repo, containers, pty, msg, create);
  const res = await run(() => uc.execute({ ...baseInput, strategy: 'make-before-break' }));

  // The request returns as soon as the gated NEW is created (the handoff runs async — §8.4); the
  // ready-gate/drain/activate happen in the background, so we await it before asserting on them.
  assert.equal(res.toHttpResponse().statusCode, 201, 'returns the new session immediately (async handoff)');
  assert.equal(createInput.workerActivation, 'gated', 'new container is created GATED');
  await uc.awaitPendingHandoff();

  // The new container's readiness is probed BEFORE the old is stopped (no two pullers).
  const firstExec = containers.log.findIndex((l) => l.startsWith('exec:new-c:'));
  const stopOld = containers.log.findIndex((l) => l === 'stop:old-c:135');
  assert.ok(firstExec >= 0, 'polled new-c readiness');
  assert.ok(stopOld >= 0, 'stopped old-c with the 135s graceful-drain timeout');
  assert.ok(firstExec < stopOld, 'readiness gate runs BEFORE draining the old');
  assert.ok(containers.log.includes('remove:old-c'), 'removed the old container');
  assert.ok(repo.deleted.includes('sess-old'), 'deleted the old session row');

  // activate is sent (after teardown) and `drain` is NOT broadcast (would hit the new gated worker too).
  assert.deepEqual(msg.controls, [[AGENT, 'activate']], 'only activate, never drain, on make-before-break');
});

test('make-before-break rollback: unhealthy new is removed, old is NEVER touched', async () => {
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); containers.running.add('old-c'); containers.readyAfterPolls = Infinity; // never ready
  const pty = new FakePty(); const msg = new FakeMessaging();
  const create = fakeCreate(repo, 'new-c', 'new-sb');

  const uc = build(repo, containers, pty, msg, create);
  const res = await run(() => uc.execute({ ...baseInput, strategy: 'make-before-break' }));

  // Create succeeded → 201 returned immediately; the unhealthy-new ROLLBACK happens in the background
  // handoff (the outcome is observable on the activity stream, not the HTTP status — §8.4).
  assert.equal(res.toHttpResponse().statusCode, 201, 'create accepted; rollback is async');
  await uc.awaitPendingHandoff();
  // OLD untouched — still serving (the whole point: a bad build is never an outage).
  assert.ok(!containers.log.includes('stop:old-c:135'), 'old container NOT stopped');
  assert.ok(!repo.deleted.includes('sess-old'), 'old session NOT deleted');
  // NEW rolled back.
  assert.ok(containers.log.some((l) => l.startsWith('stop:new-c')), 'new container stopped');
  assert.ok(containers.log.includes('remove:new-c'), 'new container removed');
  assert.ok(repo.deleted.includes('sess-new'), 'new session row deleted');
  assert.deepEqual(msg.controls, [], 'no activate (and no drain) on rollback');
});

test('drain-replace (wipeMemory): graceful drain control + teardown + plain (non-gated) create', async () => {
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); containers.running.add('old-c');
  const pty = new FakePty(); const msg = new FakeMessaging();
  let createInput: any;
  const create = fakeCreate(repo, 'new-c', 'new-sb', { onInput: (i) => { createInput = i; } });

  await run(() => build(repo, containers, pty, msg, create).execute({ ...baseInput, wipeMemory: true }));

  assert.equal(createInput.workerActivation, undefined, 'drain-replace create is NOT gated');
  assert.ok(msg.controls.some(([, a]) => a === 'drain'), 'sent the graceful drain control');
  assert.ok(!msg.controls.some(([, a]) => a === 'activate'), 'no activate on drain-replace');
  assert.ok(!containers.log.some((l) => l.startsWith('exec:')), 'no readiness poll on drain-replace');
  assert.ok(containers.log.includes('stop:old-c:135'), 'old drained with the 135s timeout');
});

test('freshConversation forces drain-replace + NO mid-drain docker-exec rm (race fix)', async () => {
  // Regression: under `drain` the worker keeps writing its session transcript while draining, so the
  // old `docker exec rm .../sessions` (issued before stopContainer) was re-created by the worker →
  // not actually fresh. Fresh-conversation now (a) forces drain-replace and (b) deletes session state
  // HOST-SIDE after teardown — never via `executeCommand` on a still-draining container.
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); containers.running.add('old-c'); // old IS running…
  const pty = new FakePty(); const msg = new FakeMessaging();
  let createInput: any;
  const create = fakeCreate(repo, 'new-c', 'new-sb', { onInput: (i) => { createInput = i; } });

  await run(() => build(repo, containers, pty, msg, create).execute({ ...baseInput, freshConversation: true }));

  // …yet freshConversation forces drain-replace (NOT make-before-break / gated), and there is NO
  // `executeCommand` (docker exec rm) against the draining container.
  assert.equal(createInput.workerActivation, undefined, 'freshConversation → drain-replace (ungated)');
  assert.ok(!containers.log.some((l) => l.startsWith('run:')), 'no mid-drain docker-exec rm');
  assert.ok(msg.controls.some(([, a]) => a === 'drain'), 'graceful drain control sent');
  assert.ok(containers.log.includes('stop:old-c:135'), 'old torn down before the host-side rm');
});

test('drain-replace fallback: no RUNNING old peer → drain-replace (not make-before-break)', async () => {
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); /* old-c NOT running */
  const pty = new FakePty(); const msg = new FakeMessaging();
  let createInput: any;
  const create = fakeCreate(repo, 'new-c', 'new-sb', { onInput: (i) => { createInput = i; } });

  await run(() => build(repo, containers, pty, msg, create).execute({ ...baseInput }));

  assert.equal(createInput.workerActivation, undefined, 'no running peer → drain-replace (ungated create)');
  assert.ok(msg.controls.some(([, a]) => a === 'drain'), 'drain control sent');
});

test('DEFAULT (running peer, no strategy) → drain-replace, NOT make-before-break (sync-timeout fix)', async () => {
  // make-before-break runs the boot + ready-wait + drain synchronously inside the recreate HTTP
  // request → blows past server/client timeouts (live: `recreate all` got UND_ERR_SOCKET after one
  // agent). So it is OPT-IN; the default — even with a healthy running peer — is drain-replace (fast,
  // synchronous-safe; the worker still drains gracefully via s6).
  const repo = new FakeRepo(); repo.sessions = [session('sess-old', 'old-c', 'old-sb')];
  const containers = new FakeContainers(); containers.running.add('old-c'); // healthy running peer
  const pty = new FakePty(); const msg = new FakeMessaging();
  let createInput: any;
  const create = fakeCreate(repo, 'new-c', 'new-sb', { onInput: (i) => { createInput = i; } });

  await run(() => build(repo, containers, pty, msg, create).execute({ ...baseInput })); // no strategy

  assert.equal(createInput.workerActivation, undefined, 'default is drain-replace (ungated), not gated make-before-break');
  assert.ok(!containers.log.some((l) => l.startsWith('exec:')), 'no readiness poll (the slow synchronous step) on the default path');
  assert.ok(msg.controls.some(([, a]) => a === 'drain') && !msg.controls.some(([, a]) => a === 'activate'), 'drain, not activate');
});
