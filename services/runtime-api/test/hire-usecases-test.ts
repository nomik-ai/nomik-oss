#!/usr/bin/env tsx
// Unit tests — RequestHireUseCase + ResolveHireUseCase.
//
// APPROVAL-SOTA ⑤ — ONE ledger. The hire use cases no longer touch a KV approval
// repository: the agent.hire approval is BORN + resolved + mirrored in workspaces-api
// PG (the sole ledger). These use cases own the hire AGGREGATE lifecycle only, so the
// fakes here cover just the agents-api hire client + the hire-event publisher.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:hire-usecases

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryHireRepository } from '../src/infrastructure/repositories/InMemoryHireRepository';
import { RequestHireUseCase } from '../src/application/usecases/RequestHire/RequestHireUseCase';
import { ResolveHireUseCase } from '../src/application/usecases/ResolveHire/ResolveHireUseCase';
import { HireState } from '../src/domain/hire/HireState';
import {
  AgentsApiHireClient,
  AgentsApiHireRequest,
  AgentsApiHireResult,
} from '../src/application/hire/AgentsApiHireClient';
import { HireEventPublisher } from '../src/application/hire/HireEventPublisher';
import { HireEvent } from '../src/domain/hire/HireEvent';

const WS = '00000000-0000-0000-0000-000000000001';
const ORACLE_AGENT = { userId: 'agt-oracle', displayName: 'Nomik' };
const OPERATOR = { userId: 'usr-op-1', displayName: 'Operator' };

// ── fakes ─────────────────────────────────────────────────────────────────

class FakeHireClient implements AgentsApiHireClient {
  public lastRequest?: AgentsApiHireRequest;
  public next: AgentsApiHireResult | Error = { agentId: 'agt-default', runtimeSessionId: 'sess-default' };

  async hire(request: AgentsApiHireRequest): Promise<AgentsApiHireResult> {
    this.lastRequest = request;
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

class FakePublisher implements HireEventPublisher {
  public events: HireEvent[] = [];
  async publish(event: HireEvent): Promise<void> { this.events.push(event); }
  states(): string[] { return this.events.map((e) => e.state); }
}

function buildUseCases() {
  const repo = new InMemoryHireRepository();
  const hireClient = new FakeHireClient();
  const publisher = new FakePublisher();
  const requestUc = new RequestHireUseCase(repo, publisher);
  const resolveUc = new ResolveHireUseCase(repo, hireClient, publisher);
  return { repo, hireClient, publisher, requestUc, resolveUc };
}

// ── RequestHireUseCase ────────────────────────────────────────────────────

test('RequestHire: creates AWAITING_APPROVAL hire aggregate + event', async () => {
  const { repo, publisher, requestUc } = buildUseCases();
  const result = await requestUc.execute({
    workspaceId: WS,
    requester: ORACLE_AGENT,
    role: 'CFO',
    expertise: ['finance'],
    reason: 'Need budgeting',
    channelId: 'grp.test',
    messageId: 'msg-1',
  });

  assert.match(result.hireId, /^h-/);
  assert.match(result.approvalId, /^a-/);
  assert.equal(result.action, 'Hire a CFO');
  assert.equal(result.state, HireState.AWAITING_APPROVAL);

  const hire = await repo.findById(result.hireId);
  assert.ok(hire);
  assert.equal(hire?.state, HireState.AWAITING_APPROVAL);
  assert.equal(hire?.role, 'CFO');
  assert.equal(hire?.requester.userId, ORACLE_AGENT.userId);
  assert.equal(hire?.approvalId, result.approvalId);
  assert.notEqual(hire?.requester.userId, OPERATOR.userId);

  assert.deepEqual(publisher.states(), [HireState.AWAITING_APPROVAL]);
});

test('RequestHire: sanitizes em-dash role in the action label (H9)', async () => {
  const { requestUc } = buildUseCases();
  const r = await requestUc.execute({
    workspaceId: WS,
    requester: ORACLE_AGENT,
    role: 'CFO — Chief Financial Officer',
  });
  assert.equal(r.action, 'Hire a CFO - Chief Financial Officer');
});

// ── ResolveHireUseCase: deny ──────────────────────────────────────────────

test('ResolveHire: deny path → DENIED, no agents-api call', async () => {
  const { hireClient, publisher, requestUc, resolveUc } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });

  const result = await resolveUc.execute({
    workspaceId: WS,
    approvalId: created.approvalId,
    decision: 'deny',
    reason: 'budget freeze',
    approver: OPERATOR,
  });

  assert.equal(result.finalState, HireState.DENIED);
  assert.equal(hireClient.lastRequest, undefined);
  assert.deepEqual(publisher.states(), [HireState.AWAITING_APPROVAL, HireState.DENIED]);
});

// ── ResolveHireUseCase: approve happy path ────────────────────────────────

test('ResolveHire: approve happy path → APPROVED → PROVISIONING → ACTIVE', async () => {
  const { hireClient, publisher, requestUc, resolveUc } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  hireClient.next = { agentId: 'agt-cfo', runtimeSessionId: 'sess-1' };

  const result = await resolveUc.execute({
    workspaceId: WS,
    approvalId: created.approvalId,
    decision: 'approve',
    approver: OPERATOR,
  });

  assert.equal(result.finalState, HireState.ACTIVE);
  assert.equal(result.agentId, 'agt-cfo');
  assert.equal(result.runtimeSessionId, 'sess-1');

  assert.equal(hireClient.lastRequest?.role, 'CFO');
  assert.equal(hireClient.lastRequest?.requestedBy.userId, OPERATOR.userId);
  assert.equal(hireClient.lastRequest?.workspaceId, WS);

  assert.deepEqual(publisher.states(), [
    HireState.AWAITING_APPROVAL,
    HireState.APPROVED,
    HireState.PROVISIONING,
    HireState.ACTIVE,
  ]);
});

// ── ResolveHireUseCase: approve fleet-dormant ─────────────────────────────

test('ResolveHire: approve fleet-dormant → BLOCKED_FLEET_DORMANT (NOT terminal)', async () => {
  const { hireClient, publisher, repo, requestUc, resolveUc } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  hireClient.next = { agentId: 'agt-cfo', runtimeSessionId: null };

  const result = await resolveUc.execute({
    workspaceId: WS,
    approvalId: created.approvalId,
    decision: 'approve',
    approver: OPERATOR,
  });

  assert.equal(result.finalState, HireState.BLOCKED_FLEET_DORMANT);
  assert.equal(result.agentId, 'agt-cfo');
  assert.equal(result.runtimeSessionId, undefined);

  const hire = await repo.findById(created.hireId);
  assert.equal(hire?.state, HireState.BLOCKED_FLEET_DORMANT);

  assert.deepEqual(publisher.states(), [
    HireState.AWAITING_APPROVAL,
    HireState.APPROVED,
    HireState.PROVISIONING,
    HireState.BLOCKED_FLEET_DORMANT,
  ]);
});

// ── ResolveHireUseCase: retryProvisioning (PR3 hook) ──────────────────────

test('ResolveHire: retryProvisioning replays a stuck hire to ACTIVE', async () => {
  const { hireClient, publisher, repo, requestUc, resolveUc } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  hireClient.next = { agentId: 'agt-cfo', runtimeSessionId: null };
  await resolveUc.execute({
    workspaceId: WS, approvalId: created.approvalId, decision: 'approve', approver: OPERATOR,
  });
  assert.equal((await repo.findById(created.hireId))?.state, HireState.BLOCKED_FLEET_DORMANT);

  publisher.events.length = 0;
  hireClient.next = { agentId: 'agt-cfo', runtimeSessionId: 'sess-after-connect' };

  const retryResult = await resolveUc.retryProvisioning(created.hireId);
  assert.equal(retryResult.finalState, HireState.ACTIVE);
  assert.equal(retryResult.runtimeSessionId, 'sess-after-connect');

  assert.deepEqual(publisher.states(), [HireState.PROVISIONING, HireState.ACTIVE]);
});

test('ResolveHire: retryProvisioning rejects hires not in BLOCKED_FLEET_DORMANT', async () => {
  const { hireClient, requestUc, resolveUc } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  hireClient.next = { agentId: 'agt-cfo', runtimeSessionId: 'sess-1' };
  await resolveUc.execute({ workspaceId: WS, approvalId: created.approvalId, decision: 'approve', approver: OPERATOR });
  await assert.rejects(
    () => resolveUc.retryProvisioning(created.hireId),
    /cannot retry from state ACTIVE/,
  );
});

// ── ResolveHireUseCase: failure paths ─────────────────────────────────────

test('ResolveHire: agents-api error → FAILED (terminal)', async () => {
  const { hireClient, publisher, requestUc, resolveUc, repo } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  hireClient.next = new Error('agents-api 503');

  const result = await resolveUc.execute({
    workspaceId: WS, approvalId: created.approvalId, decision: 'approve', approver: OPERATOR,
  });
  assert.equal(result.finalState, HireState.FAILED);
  assert.match(result.errorMessage ?? '', /agents-api 503/);
  assert.equal((await repo.findById(created.hireId))?.state, HireState.FAILED);
  assert.equal(publisher.states().at(-1), HireState.FAILED);
});

test('ResolveHire: self-approval (operator === requester) → FAILED via SelfApprovalError', async () => {
  const { publisher, requestUc, resolveUc, repo } = buildUseCases();
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });

  const result = await resolveUc.execute({
    workspaceId: WS,
    approvalId: created.approvalId,
    decision: 'approve',
    approver: ORACLE_AGENT,
  });
  assert.equal(result.finalState, HireState.FAILED);
  assert.match(result.errorMessage ?? '', /self-approval is forbidden/);
  assert.equal((await repo.findById(created.hireId))?.state, HireState.FAILED);
  assert.equal(publisher.states().at(-1), HireState.FAILED);
});

test('ResolveHire: missing approvalId → throws (no orphan transitions)', async () => {
  const { resolveUc } = buildUseCases();
  await assert.rejects(
    () => resolveUc.execute({
      workspaceId: WS, approvalId: 'a-does-not-exist', decision: 'approve', approver: OPERATOR,
    }),
    /No HireRequest found/,
  );
});

// ── RequestHireUseCase.materializeFromApproval (HireMaterializer path) ───

test('materializeFromApproval: creates new hire when none exists', async () => {
  const { repo, publisher, requestUc } = buildUseCases();
  const r = await requestUc.materializeFromApproval({
    workspaceId: WS,
    approvalId: 'a-from-watcher-1',
    requester: ORACLE_AGENT,
    role: 'Designer',
    expertise: ['figma'],
    channelId: 'channel.global',
  });
  assert.equal(r.alreadyExisted, false);
  assert.match(r.hireId, /^h-/);
  const hire = await repo.findById(r.hireId);
  assert.equal(hire?.state, HireState.AWAITING_APPROVAL);
  assert.equal(hire?.role, 'Designer');
  assert.equal(hire?.approvalId, 'a-from-watcher-1');
  assert.deepEqual(publisher.states(), [HireState.AWAITING_APPROVAL]);
});

test('materializeFromApproval: idempotent — returns existing hire on duplicate', async () => {
  const { publisher, requestUc } = buildUseCases();
  const first = await requestUc.materializeFromApproval({
    workspaceId: WS, approvalId: 'a-dup', requester: ORACLE_AGENT, role: 'CFO',
  });
  publisher.events.length = 0;
  const second = await requestUc.materializeFromApproval({
    workspaceId: WS, approvalId: 'a-dup', requester: ORACLE_AGENT, role: 'CFO',
  });
  assert.equal(second.hireId, first.hireId);
  assert.equal(second.alreadyExisted, true);
  assert.deepEqual(publisher.states(), []);
});

test('materializeFromApproval: also sanitizes the role (H9 consistency)', async () => {
  const { repo, requestUc } = buildUseCases();
  const r = await requestUc.materializeFromApproval({
    workspaceId: WS, approvalId: 'a-em-dash', requester: ORACLE_AGENT,
    role: 'CFO — Chief Financial Officer',
  });
  const hire = await repo.findById(r.hireId);
  assert.equal(hire?.role, 'CFO - Chief Financial Officer');
});

test('ResolveHire: cross-workspace approval → rejected (defense in depth)', async () => {
  const { repo, hireClient, publisher } = buildUseCases();
  const requestUc = new RequestHireUseCase(repo, publisher);
  const created = await requestUc.execute({ workspaceId: WS, requester: ORACLE_AGENT, role: 'CFO' });
  const resolveUc = new ResolveHireUseCase(repo, hireClient, publisher);
  await assert.rejects(
    () => resolveUc.execute({
      workspaceId: '00000000-0000-0000-0000-000000000099',
      approvalId: created.approvalId,
      decision: 'approve',
      approver: OPERATOR,
    }),
    /does not belong to workspace/,
  );
});
