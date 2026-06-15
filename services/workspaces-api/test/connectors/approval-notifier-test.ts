#!/usr/bin/env tsx
// ACTION-APPROVAL-GATE.md P3 — ApprovalNotifier CI gate (pure; no NATS, no PG).
//
// Proves the wake publishes use the EXACT subjects the broker proves (inbox +
// board nudge), the canonical transition fires, and — APPROVAL-SOTA ② — that NO
// `system.approval` channel receipt is posted (the card.approval widget IS the
// receipt; a second line duplicated + raced it). Fails soft with no bus.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:approval-notifier

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalNotifier, outcomeText } from '../../src/modules/approvals/ApprovalNotifier';

const dec = new TextDecoder();

function makeBusCapture() {
  const ncPubs: Array<{ subject: string; data: any }> = [];
  const jsPubs: Array<{ subject: string; data: any }> = [];
  const bus = {
    nc: { publish: (subject: string, data: Uint8Array) => { ncPubs.push({ subject, data: JSON.parse(dec.decode(data)) }); } },
    js: { publish: async (subject: string, data: Uint8Array) => { jsPubs.push({ subject, data: JSON.parse(dec.decode(data)) }); } },
  };
  return { bus, ncPubs, jsPubs };
}

const WS = 'ws-1';
const baseRecord = (over: Record<string, unknown> = {}) => ({
  id: 'a-1', workspaceId: WS, requesterId: 'agent-7',
  action: { kind: 'connector.action', connectorKind: 'github', actionName: 'api', summary: 'github.api' },
  riskCategory: 'release', gateLevel: 'approval',
  evidence: { summary: 'github.api' }, channelId: 'general',
  status: 'executed', expiresAt: '2026-05-27T00:00:00.000Z',
  audit: [{ at: '2026-05-27T00:00:00.000Z', event: 'requested', by: 'agent-7' }],
  createdAt: '2026-05-27T00:00:00.000Z',
  ...over,
}) as any;

test('notifyResolved: executed → wakes requester (inbox + board nudge), NO channel receipt', async () => {
  const { bus, ncPubs, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  await notifier.notifyResolved(baseRecord());

  const inbox = jsPubs.find((p) => p.subject === `t.${WS}.agents.inbox.agent-7`);
  assert.ok(inbox, 'inbox publish to the requester');
  assert.equal(inbox!.data.wakeAuthorized, true);
  assert.match(inbox!.data.content, /Approved \+ executed/);

  const nudge = ncPubs.find((p) => p.subject === `t.${WS}.agents.board.task.updated`);
  assert.ok(nudge, 'board nudge published on core NATS');
  assert.equal(nudge!.data.owner, 'agent-7');

  // APPROVAL-SOTA ② — the card.approval widget IS the receipt; we no longer post a
  // duplicate `system.approval` channel message (it raced + duplicated the card flip).
  // (The inbox wake legitimately uses from:'system.approval'; the receipt was a CHANNEL
  // publish — assert nothing lands on a channel subject.)
  assert.ok(!jsPubs.some((p) => p.subject.includes('.channel.')), 'no channel receipt is posted');
});

test('notifyResolved: even with a channelId, posts NO channel receipt (card is the receipt)', async () => {
  const { bus, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  await notifier.notifyResolved(baseRecord({ channelId: 'channel.general' }));
  assert.ok(jsPubs.some((p) => p.subject.includes('.inbox.')), 'inbox wake still fires');
  assert.ok(!jsPubs.some((p) => p.subject.includes('.channel.')), 'no channel receipt regardless of channelId');
});

test('notifyResolved: no bus (dev / no NATS) → no throw, no publishes', async () => {
  const notifier = new ApprovalNotifier({ getBus: async () => null });
  await assert.doesNotReject(() => notifier.notifyResolved(baseRecord()));
});

test('notifyResolved: a publish error is swallowed (best-effort)', async () => {
  const bus = {
    nc: { publish: () => {} },
    js: { publish: async () => { throw new Error('nats down'); } },
  };
  const notifier = new ApprovalNotifier({ getBus: async () => bus as any });
  await assert.doesNotReject(() => notifier.notifyResolved(baseRecord()));
});

// ── APPROVAL-FLOW-REDESIGN v0.3.0 — canonical transition event only ──
// The legacy `agents.approval.resolved` alias subject is RETIRED. Every
// consumer (WorkflowRunner included) reads `agents.approval.transition`.

test('notifyResolved: publishes canonical agents.approval.transition (D-AP-10) on executed', async () => {
  const { bus, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  await notifier.notifyResolved(baseRecord({ status: 'executed', result: { messageId: 'gh-1' } }));
  const tx = jsPubs.find((p) => p.subject === `t.${WS}.agents.approval.transition`);
  assert.ok(tx, 'canonical transition event published');
  assert.equal(tx!.data.approvalId, 'a-1');
  assert.equal(tx!.data.to, 'executed');
  assert.equal(tx!.data.from, 'carrying-out');
  assert.equal(tx!.data.backend, 'pg');
  assert.deepEqual(tx!.data.result, { messageId: 'gh-1' });
});

test('notifyResolved: transition fires on approved with reason carried for denials', async () => {
  const { bus, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  await notifier.notifyResolved(baseRecord({
    status: 'approved',
    approverId: 'usr-op-1',
    decidedAt: '2026-05-27T01:00:00.000Z',
  }));
  const tx = jsPubs.find((p) => p.subject === `t.${WS}.agents.approval.transition`);
  assert.ok(tx, 'transition event published on approved');
  assert.equal(tx!.data.approvalId, 'a-1');
  assert.equal(tx!.data.to, 'approved');
  assert.equal(tx!.data.from, 'pending');
  assert.equal(tx!.data.by, 'human:usr-op-1');
  assert.equal(tx!.data.backend, 'pg');
});

test('notifyResolved: transition on denied carries the deny reason', async () => {
  const { bus, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  await notifier.notifyResolved(baseRecord({
    status: 'denied',
    approverId: 'usr-op-1',
    audit: [
      { at: '2026-05-27T00:00:00.000Z', event: 'requested', by: 'agent-7' },
      { at: '2026-05-27T01:00:00.000Z', event: 'denied', by: 'usr-op-1', detail: 'budget freeze' },
    ],
  }));
  const tx = jsPubs.find((p) => p.subject === `t.${WS}.agents.approval.transition`);
  assert.ok(tx);
  assert.equal(tx!.data.to, 'denied');
  assert.equal(tx!.data.reason, 'budget freeze');
});

test('notifyResolved: legacy agents.approval.resolved subject is NEVER emitted', async () => {
  const { bus, jsPubs } = makeBusCapture();
  const notifier = new ApprovalNotifier({ getBus: async () => bus });
  for (const status of ['approved', 'denied', 'executed', 'failed'] as const) {
    jsPubs.length = 0;
    await notifier.notifyResolved(baseRecord({ status, approverId: 'usr-op-1' }));
    assert.ok(!jsPubs.some((p) => p.subject === `t.${WS}.agents.approval.resolved`),
      `legacy alias must not fire (status=${status})`);
    assert.ok(jsPubs.some((p) => p.subject === `t.${WS}.agents.approval.transition`),
      `canonical transition must fire (status=${status})`);
  }
});

test('outcomeText: covers each terminal status', () => {
  assert.match(outcomeText(baseRecord({ status: 'executed' })), /Approved \+ executed/);
  assert.match(outcomeText(baseRecord({ status: 'failed' })), /execution failed/);
  assert.match(outcomeText(baseRecord({ status: 'approved' })), /^✅ Approved:/);
  assert.match(
    outcomeText(baseRecord({ status: 'denied', audit: [{ at: 'x', event: 'denied', by: 'h', detail: 'too risky' }] })),
    /Denied.*too risky/,
  );
});
