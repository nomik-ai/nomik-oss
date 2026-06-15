#!/usr/bin/env tsx
// Unit tests — HireRequest aggregate + state machine + buildHireEvent envelope.
//
// Covers every valid + invalid state transition, self-approval guard, role
// sanitization (the H9 fix moved here from agents-api/_s2s/hire), and
// snapshot/restore round-trip. No external services; pure domain logic.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:hire-aggregate

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  HireRequest,
  SelfApprovalError,
  sanitizeRoleName,
} from '../src/domain/hire/HireRequest';
import {
  HireState,
  InvalidHireTransitionError,
  TERMINAL_STATES,
  canTransition,
  isTerminal,
} from '../src/domain/hire/HireState';
import { buildHireEvent, hireEventSubject } from '../src/domain/hire/HireEvent';

const REQUESTER = { userId: 'agt-oracle', displayName: 'Nomik' };
const OPERATOR = { userId: 'usr-op-1', displayName: 'Operator' };

function fresh(overrides: Partial<{ role: string; expertise: string[] }> = {}): HireRequest {
  return HireRequest.create({
    workspaceId: '00000000-0000-0000-0000-000000000001',
    requester: REQUESTER,
    role: overrides.role ?? 'CFO',
    expertise: overrides.expertise ?? ['finance'],
    approvalId: 'a-test-1',
    channelId: 'grp.test-channel',
    messageId: 'msg-1',
  });
}

// ── factory ───────────────────────────────────────────────────────────────

test('factory: starts in REQUESTED state with frozen expertise', () => {
  const h = fresh();
  assert.equal(h.state, HireState.REQUESTED);
  assert.equal(h.role, 'CFO');
  assert.deepEqual([...h.expertise], ['finance']);
  assert.match(h.id, /^h-[0-9a-f-]+$/);
  assert.ok(h.createdAt instanceof Date);
});

test('factory: sanitizes em-dash in role name (H9 fix)', () => {
  const h = fresh({ role: 'CFO — Chief Financial Officer' });
  // em-dash → ASCII hyphen, surrounding spaces collapsed
  assert.equal(h.role, 'CFO - Chief Financial Officer');
});

test('factory: sanitizes unicode dashes and disallowed chars', () => {
  assert.equal(sanitizeRoleName('Data–Engineer'), 'Data-Engineer');     // en-dash
  assert.equal(sanitizeRoleName('Lead—DevOps'), 'Lead-DevOps');         // em-dash
  assert.equal(sanitizeRoleName('CTO/Co-Founder!'), 'CTO Co-Founder');       // /,! stripped
  assert.equal(sanitizeRoleName('  spaces   collapsed  '), 'spaces collapsed');
});

test('factory: truncates role names at 100 chars', () => {
  const long = 'Senior'.repeat(50);
  const h = fresh({ role: long });
  assert.equal(h.role.length, 100);
});

test('factory: rejects empty role', () => {
  assert.throws(() => HireRequest.create({
    workspaceId: 'ws-1',
    requester: REQUESTER,
    role: '   !!!   ', // all sanitized away
    approvalId: 'a-1',
  }), /Role is required/);
});

test('factory: rejects missing workspaceId / requester / approvalId', () => {
  assert.throws(() => HireRequest.create({
    workspaceId: '',
    requester: REQUESTER,
    role: 'CFO',
    approvalId: 'a-1',
  }), /workspaceId is required/);

  assert.throws(() => HireRequest.create({
    workspaceId: 'ws-1',
    requester: { userId: '', displayName: 'x' },
    role: 'CFO',
    approvalId: 'a-1',
  }), /requester\.userId/);

  assert.throws(() => HireRequest.create({
    workspaceId: 'ws-1',
    requester: REQUESTER,
    role: 'CFO',
    approvalId: '',
  }), /approvalId is required/);
});

// ── happy-path lifecycle ──────────────────────────────────────────────────

test('lifecycle: REQUESTED → AWAITING_APPROVAL → APPROVED → PROVISIONING → ACTIVE', () => {
  const h = fresh();
  h.markAwaitingApproval();
  assert.equal(h.state, HireState.AWAITING_APPROVAL);

  h.markApproved(OPERATOR);
  assert.equal(h.state, HireState.APPROVED);
  assert.equal(h.approver?.userId, OPERATOR.userId);
  assert.ok(h.approvedAt instanceof Date);

  h.markProvisioning();
  assert.equal(h.state, HireState.PROVISIONING);
  assert.ok(h.provisioningStartedAt instanceof Date);

  h.markActive('agent-uuid-cfo', 'sess-uuid-1');
  assert.equal(h.state, HireState.ACTIVE);
  assert.equal(h.agentId, 'agent-uuid-cfo');
  assert.equal(h.runtimeSessionId, 'sess-uuid-1');
  assert.ok(h.activeAt instanceof Date);
});

test('lifecycle: deny path REQUESTED → AWAITING_APPROVAL → DENIED', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markDenied(OPERATOR, 'budget freeze');
  assert.equal(h.state, HireState.DENIED);
  assert.equal(h.denyReason, 'budget freeze');
  assert.equal(h.approver?.userId, OPERATOR.userId);
});

test('lifecycle: fleet-dormant path → BLOCKED_FLEET_DORMANT → re-PROVISIONING → ACTIVE', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markApproved(OPERATOR);
  h.markProvisioning();
  h.markBlockedFleetDormant('agent-uuid-cfo');
  assert.equal(h.state, HireState.BLOCKED_FLEET_DORMANT);
  assert.equal(h.agentId, 'agent-uuid-cfo');
  assert.ok(h.blockedAt instanceof Date);

  // StuckAgentReviver (PR3) replays PROVISIONING after connector activate.
  h.markProvisioning();
  assert.equal(h.state, HireState.PROVISIONING);

  h.markActive('agent-uuid-cfo', 'sess-uuid-1');
  assert.equal(h.state, HireState.ACTIVE);
});

// ── self-approval guard (H8 structural fix) ───────────────────────────────

test('self-approval: markApproved rejects when approver.userId === requester.userId', () => {
  const h = fresh();
  h.markAwaitingApproval();
  assert.throws(() => h.markApproved(REQUESTER), SelfApprovalError);
  // State must remain AWAITING_APPROVAL after the throw.
  assert.equal(h.state, HireState.AWAITING_APPROVAL);
});

test('self-approval: markDenied rejects when approver.userId === requester.userId', () => {
  const h = fresh();
  h.markAwaitingApproval();
  assert.throws(() => h.markDenied(REQUESTER, 'no'), SelfApprovalError);
  assert.equal(h.state, HireState.AWAITING_APPROVAL);
});

// ── invalid transitions ───────────────────────────────────────────────────

test('invalid: cannot skip AWAITING_APPROVAL', () => {
  const h = fresh();
  assert.throws(() => h.markApproved(OPERATOR), InvalidHireTransitionError);
  assert.throws(() => h.markProvisioning(), InvalidHireTransitionError);
  assert.throws(() => h.markActive('a', 's'), InvalidHireTransitionError);
});

test('invalid: cannot approve after deny', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markDenied(OPERATOR);
  assert.throws(() => h.markApproved(OPERATOR), InvalidHireTransitionError);
});

test('invalid: cannot transition out of terminal ACTIVE', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markApproved(OPERATOR);
  h.markProvisioning();
  h.markActive('a', 's');
  assert.throws(() => h.markFailed('post-active'), InvalidHireTransitionError);
  assert.throws(() => h.markProvisioning(), InvalidHireTransitionError);
});

test('invalid: cannot transition out of terminal FAILED', () => {
  const h = fresh();
  h.markFailed('boot error');
  assert.throws(() => h.markAwaitingApproval(), InvalidHireTransitionError);
});

test('invalid: cannot mark BLOCKED_FLEET_DORMANT before PROVISIONING', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markApproved(OPERATOR);
  // Skipping markProvisioning() — should reject.
  assert.throws(() => h.markBlockedFleetDormant('agent-uuid'), InvalidHireTransitionError);
});

// ── helpers ───────────────────────────────────────────────────────────────

test('helpers: isTerminal + TERMINAL_STATES', () => {
  assert.equal(isTerminal(HireState.ACTIVE), true);
  assert.equal(isTerminal(HireState.DENIED), true);
  assert.equal(isTerminal(HireState.FAILED), true);
  // BLOCKED_FLEET_DORMANT must NOT be terminal — StuckAgentReviver can retry.
  assert.equal(isTerminal(HireState.BLOCKED_FLEET_DORMANT), false);
  assert.equal(isTerminal(HireState.AWAITING_APPROVAL), false);
  assert.equal(TERMINAL_STATES.size, 3);
});

test('helpers: canTransition matches every aggregate method', () => {
  // Each valid transition declared in HireState.ts must be reachable by a
  // corresponding aggregate method. This is the canary that keeps the
  // transition map and the aggregate API in sync.
  assert.equal(canTransition(HireState.REQUESTED, HireState.AWAITING_APPROVAL), true);
  assert.equal(canTransition(HireState.AWAITING_APPROVAL, HireState.APPROVED), true);
  assert.equal(canTransition(HireState.APPROVED, HireState.PROVISIONING), true);
  assert.equal(canTransition(HireState.PROVISIONING, HireState.ACTIVE), true);
  assert.equal(canTransition(HireState.PROVISIONING, HireState.BLOCKED_FLEET_DORMANT), true);
  assert.equal(canTransition(HireState.BLOCKED_FLEET_DORMANT, HireState.PROVISIONING), true);
  assert.equal(canTransition(HireState.AWAITING_APPROVAL, HireState.DENIED), true);

  // FAILED is reachable from every non-terminal state.
  assert.equal(canTransition(HireState.REQUESTED, HireState.FAILED), true);
  assert.equal(canTransition(HireState.AWAITING_APPROVAL, HireState.FAILED), true);
  assert.equal(canTransition(HireState.APPROVED, HireState.FAILED), true);
  assert.equal(canTransition(HireState.PROVISIONING, HireState.FAILED), true);
  assert.equal(canTransition(HireState.BLOCKED_FLEET_DORMANT, HireState.FAILED), true);

  // Terminal states reject everything.
  for (const terminal of [HireState.ACTIVE, HireState.DENIED, HireState.FAILED]) {
    for (const target of Object.values(HireState)) {
      assert.equal(canTransition(terminal, target), false,
        `terminal ${terminal} must reject transition to ${target}`);
    }
  }
});

// ── snapshot / restore ────────────────────────────────────────────────────

test('snapshot/restore: round-trip preserves all fields and state', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markApproved(OPERATOR);
  h.markProvisioning();
  h.markBlockedFleetDormant('agent-uuid-cfo');

  const snap = h.snapshot();
  const restored = HireRequest.restore(snap);

  assert.equal(restored.id, h.id);
  assert.equal(restored.state, h.state);
  assert.equal(restored.role, h.role);
  assert.equal(restored.approver?.userId, OPERATOR.userId);
  assert.equal(restored.agentId, 'agent-uuid-cfo');
  assert.deepEqual([...restored.expertise], [...h.expertise]);
  assert.equal(restored.blockedAt?.getTime(), h.blockedAt?.getTime());

  // Restored aggregate continues the lifecycle correctly.
  restored.markProvisioning();
  assert.equal(restored.state, HireState.PROVISIONING);
});

// ── event envelope ────────────────────────────────────────────────────────

test('buildHireEvent: includes every field for a fully-populated ACTIVE hire', () => {
  const h = fresh();
  h.markAwaitingApproval();
  h.markApproved(OPERATOR);
  h.markProvisioning();
  h.markActive('agent-uuid-cfo', 'sess-uuid-1');

  const ev = buildHireEvent(h);
  assert.equal(ev.schema, 'nomik.hire.event.v1');
  assert.equal(ev.hireId, h.id);
  assert.equal(ev.state, HireState.ACTIVE);
  assert.equal(ev.role, 'CFO');
  assert.equal(ev.requesterUserId, REQUESTER.userId);
  assert.equal(ev.approverUserId, OPERATOR.userId);
  assert.equal(ev.agentId, 'agent-uuid-cfo');
  assert.equal(ev.runtimeSessionId, 'sess-uuid-1');
  assert.equal(ev.channelId, 'grp.test-channel');
  assert.equal(ev.messageId, 'msg-1');
  assert.ok(typeof ev.emittedAt === 'string');
});

test('buildHireEvent: omits approver/agentId until set', () => {
  const h = fresh();
  const ev = buildHireEvent(h);
  assert.equal(ev.approverUserId, undefined);
  assert.equal(ev.agentId, undefined);
  assert.equal(ev.runtimeSessionId, undefined);
});

test('hireEventSubject: matches the NATS topology convention', () => {
  assert.equal(
    hireEventSubject('ws-uuid', 'h-uuid', HireState.ACTIVE),
    't.ws-uuid.hire.h-uuid.ACTIVE',
  );
});
