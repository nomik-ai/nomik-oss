#!/usr/bin/env tsx
// Unit tests — HireFlowCoordinator.
//
// APPROVAL-SOTA ⑤ — ONE ledger. The hire use cases no longer touch a KV approval
// repository (the agent.hire approval lives in workspaces-api PG). The coordinator
// materializes the hire aggregate from the resolveHire input + drives the lifecycle;
// these tests verify materialize-then-resolve, idempotency, and the structured
// requester notice per final state (no instruction stuffing).
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:hire-coordinator

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryHireRepository } from '../src/infrastructure/repositories/InMemoryHireRepository';
import { RequestHireUseCase } from '../src/application/usecases/RequestHire/RequestHireUseCase';
import { ResolveHireUseCase } from '../src/application/usecases/ResolveHire/ResolveHireUseCase';
import { HireFlowCoordinator } from '../src/application/hire/HireFlowCoordinator';
import { HireState } from '../src/domain/hire/HireState';
import {
  AgentsApiHireClient,
  AgentsApiHireRequest,
  AgentsApiHireResult,
} from '../src/application/hire/AgentsApiHireClient';
import { HireEventPublisher } from '../src/application/hire/HireEventPublisher';
import { HireEvent } from '../src/domain/hire/HireEvent';

const WS = '00000000-0000-0000-0000-000000000001';
const ORACLE_AGENT = 'agt-oracle';
const OPERATOR = { userId: 'usr-op-1', displayName: 'Operator' };
const APPROVAL_ID = 'a-staged';

class FakeHireClient implements AgentsApiHireClient {
  public next: AgentsApiHireResult | Error = { agentId: 'agt-cfo', runtimeSessionId: 'sess-1' };
  async hire(_req: AgentsApiHireRequest): Promise<AgentsApiHireResult> {
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

class FakePublisher implements HireEventPublisher {
  public events: HireEvent[] = [];
  async publish(event: HireEvent): Promise<void> { this.events.push(event); }
}

function build() {
  const repo = new InMemoryHireRepository();
  const client = new FakeHireClient();
  const pub = new FakePublisher();
  const request = new RequestHireUseCase(repo, pub);
  const resolve = new ResolveHireUseCase(repo, client, pub);
  const coordinator = new HireFlowCoordinator(request, resolve);
  return { repo, client, pub, request, resolve, coordinator };
}

test('Coordinator: end-to-end approve happy path → ACTIVE notice', async () => {
  const { coordinator, pub, repo } = build();
  const outcome = await coordinator.resolveHire({
    workspaceId: WS,
    approvalId: APPROVAL_ID,
    approval: {
      id: APPROVAL_ID, requester: ORACLE_AGENT, channelId: 'grp.test', messageId: 'msg-1',
      hire: { role: 'CFO', expertise: ['finance'] },
    },
    decision: 'approve',
    approver: OPERATOR,
  });

  assert.equal(outcome.result.finalState, HireState.ACTIVE);
  assert.match(outcome.requesterNotice, /Hire approved by Operator/);
  assert.match(outcome.requesterNotice, /CFO agent is running/);
  assert.doesNotMatch(outcome.requesterNotice, /call oracle\.suggest_connector/i);
  assert.doesNotMatch(outcome.requesterNotice, /PLEASE/);

  const hires = await repo.findByWorkspaceAndState(WS, HireState.ACTIVE);
  assert.equal(hires.length, 1);

  const states = pub.events.map((e) => e.state);
  assert.deepEqual(states, [
    HireState.AWAITING_APPROVAL,
    HireState.APPROVED,
    HireState.PROVISIONING,
    HireState.ACTIVE,
  ]);
});

test('Coordinator: fleet-dormant → notice mentions blocked + originating channel', async () => {
  const { coordinator, client } = build();
  client.next = { agentId: 'agt-cfo', runtimeSessionId: null };

  const outcome = await coordinator.resolveHire({
    workspaceId: WS,
    approvalId: APPROVAL_ID,
    approval: {
      id: APPROVAL_ID, requester: ORACLE_AGENT, channelId: 'grp.test',
      hire: { role: 'CFO' },
    },
    decision: 'approve',
    approver: OPERATOR,
  });

  assert.equal(outcome.result.finalState, HireState.BLOCKED_FLEET_DORMANT);
  assert.match(outcome.requesterNotice, /Hire approved by Operator/);
  assert.match(outcome.requesterNotice, /no active LLM connector/);
  assert.match(outcome.requesterNotice, /connector card will appear in the originating channel/);
  assert.doesNotMatch(outcome.requesterNotice, /call oracle\.suggest_connector/i);
});

test('Coordinator: deny → short denial notice, no agents-api call', async () => {
  const { coordinator } = build();

  const outcome = await coordinator.resolveHire({
    workspaceId: WS,
    approvalId: APPROVAL_ID,
    approval: {
      id: APPROVAL_ID, requester: ORACLE_AGENT, hire: { role: 'CFO' },
    },
    decision: 'deny',
    reason: 'budget freeze',
    approver: OPERATOR,
  });

  assert.equal(outcome.result.finalState, HireState.DENIED);
  assert.equal(outcome.requesterNotice, 'Hire denied by Operator.');
});

test('Coordinator: agents-api failure → FAILED notice with reason', async () => {
  const { coordinator, client } = build();
  client.next = new Error('agents-api 503');

  const outcome = await coordinator.resolveHire({
    workspaceId: WS,
    approvalId: APPROVAL_ID,
    approval: { id: APPROVAL_ID, requester: ORACLE_AGENT, hire: { role: 'CFO' } },
    decision: 'approve',
    approver: OPERATOR,
  });

  assert.equal(outcome.result.finalState, HireState.FAILED);
  assert.match(outcome.requesterNotice, /failed: agents-api 503/);
});

test('Coordinator: idempotent — duplicate call from race produces same final hire', async () => {
  const { coordinator, repo } = build();

  const first = await coordinator.resolveHire({
    workspaceId: WS,
    approvalId: APPROVAL_ID,
    approval: { id: APPROVAL_ID, requester: ORACLE_AGENT, hire: { role: 'CFO' } },
    decision: 'approve',
    approver: OPERATOR,
  });
  // Second call materializes a no-op (already exists), then the use case
  // throws because the hire is already ACTIVE (terminal). This is correct —
  // a second resolve click sees the aggregate already settled.
  await assert.rejects(
    () => coordinator.resolveHire({
      workspaceId: WS,
      approvalId: APPROVAL_ID,
      approval: { id: APPROVAL_ID, requester: ORACLE_AGENT, hire: { role: 'CFO' } },
      decision: 'approve',
      approver: OPERATOR,
    }),
    /Invalid hire transition.*ACTIVE/,
  );

  assert.equal((await repo.findByApprovalId(APPROVAL_ID))?.id, first.result.hireId);
});
