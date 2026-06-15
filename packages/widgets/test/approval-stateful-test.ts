#!/usr/bin/env tsx
// PR2 — stateful CardApprovalView contract test.
//
// Verifies the polymorphic renderer correctly reflects liveState:
//   - undefined / pending  → Approve/Deny buttons present (legacy fallback)
//   - approved (no hire)   → "Approved by @X" footer, NO buttons
//   - approved + provisioning → spinning-up label
//   - approved + active    → running-agent confirmation
//   - approved + blocked   → "Needs LLM connector" amber warning
//   - approved + failed    → error message surfaced
//   - denied               → denial reason rendered
//
// Plus regression: legacy callers that don't pass liveState still get the
// Approve/Deny buttons (graceful degradation — no behavior change for
// non-PR2-wired chat surfaces).
//
// Run: pnpm --filter @nomik/widgets run test:approval-stateful

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { BlockKitRenderer } from '../src/renderer';
import type { BlockKitDoc, ApprovalLiveState } from '../src/types';

const approvalDoc: BlockKitDoc = {
  schema: 'nomik.widget.v1',
  source: { connector: 'approvals', ref: 'a-test-1' },
  blocks: [
    {
      type: 'card.approval',
      approval_id: 'a-test-1',
      action: 'Hire a CFO',
      details: 'finance lead requested',
      requester_label: 'Nomik',
      approve_action_id: 'approve.a-test-1',
      deny_action_id: 'deny.a-test-1',
    },
  ],
  actions: {
    'approve.a-test-1': { method: 'POST', path: '/api/sandbox/approvals/a-test-1/resolve' },
    'deny.a-test-1':    { method: 'POST', path: '/api/sandbox/approvals/a-test-1/resolve' },
  },
};

function render(state?: ApprovalLiveState): string {
  // React SSR inserts `<!-- -->` between adjacent text/expression nodes (so
  // hydration can match the boundary). Strip them for test assertions so the
  // regexes read like the visible UI text, not the wire format.
  const raw = renderToString(createElement(BlockKitRenderer, { doc: approvalDoc, approvalState: state }));
  return raw.replace(/<!--[\s\S]*?-->/g, '');
}

// ── pending / legacy fallback ─────────────────────────────────────────────

test('legacy fallback: no liveState → Approve + Deny buttons rendered', () => {
  const html = render(undefined);
  assert.match(html, />Approve</);
  assert.match(html, />Deny</);
  assert.match(html, /approval-footer-pending/);
  assert.match(html, /Approval needed/);
});

test('pending state explicitly → same as legacy fallback (buttons present)', () => {
  const html = render({ status: 'pending' });
  assert.match(html, />Approve</);
  assert.match(html, />Deny</);
  assert.match(html, /approval-footer-pending/);
});

// ── approved without hire (non-hire approvals) ────────────────────────────

test('approved + no hire → "Approved by @X" footer, NO buttons', () => {
  const html = render({
    status: 'approved',
    resolvedAt: new Date().toISOString(),
    approverLabel: 'Gabriel',
  });
  assert.doesNotMatch(html, />Approve</);
  assert.doesNotMatch(html, />Deny</);
  assert.match(html, /approval-footer-approved/);
  assert.match(html, /by Gabriel/);
  // Header reflects the resolved status, not "Approval needed".
  assert.match(html, /Approved · from Nomik/);
});

test('approved fallback when approverLabel missing → "by the operator"', () => {
  const html = render({ status: 'approved' });
  assert.match(html, /by the operator/);
});

// ── approved + hire lifecycle (the SOTA payoff) ───────────────────────────

test('approved + hire PROVISIONING → spinning-up footer, NO buttons', () => {
  const html = render({
    status: 'approved',
    approverLabel: 'Gabriel',
    hire: { state: 'PROVISIONING', role: 'CFO' },
  });
  assert.doesNotMatch(html, />Approve</);
  assert.doesNotMatch(html, />Deny</);
  assert.match(html, /approval-footer-hire-provisioning/);
  assert.match(html, /Spinning up the/);
  assert.match(html, /<strong>CFO<\/strong>/);
});

test('approved + hire AWAITING_APPROVAL (transient) → also shows provisioning footer', () => {
  // AWAITING_APPROVAL means the materializer just saw the KV record but the
  // resolve hasn't progressed through APPROVED→PROVISIONING yet; UX should
  // still read as "in motion" rather than "done".
  const html = render({
    status: 'approved',
    hire: { state: 'AWAITING_APPROVAL', role: 'CFO' },
  });
  assert.match(html, /approval-footer-hire-provisioning/);
});

test('approved + hire ACTIVE → green confirmation, agent id shortened', () => {
  const html = render({
    status: 'approved',
    approverLabel: 'Gabriel',
    hire: { state: 'ACTIVE', role: 'CFO', agentId: '12345678-aaaa-bbbb-cccc-deadbeef0000' },
  });
  assert.match(html, /approval-footer-hire-active/);
  assert.match(html, /agent is running/);
  // Id is shortened to 8 chars + ellipsis.
  assert.match(html, /id: 12345678…/);
  // Color signal: success (green) bg token present.
  assert.match(html, /bg-success\\?\/10/);
});

test('approved + hire BLOCKED_FLEET_DORMANT → amber warning + connector cta', () => {
  const html = render({
    status: 'approved',
    approverLabel: 'Gabriel',
    hire: { state: 'BLOCKED_FLEET_DORMANT', role: 'Designer' },
  });
  assert.match(html, /approval-footer-hire-blocked/);
  assert.match(html, /workspace needs an LLM connector/);
  assert.match(html, /<strong>Designer<\/strong>/);
  // Color signal: warning (amber) bg token.
  assert.match(html, /bg-warning\\?\/10/);
});

test('approved + hire FAILED → destructive footer + error message', () => {
  const html = render({
    status: 'approved',
    hire: { state: 'FAILED', role: 'Writer', errorMessage: 'agents-api 503' },
  });
  assert.match(html, /approval-footer-hire-failed/);
  assert.match(html, /Hire failed: agents-api 503/);
});

test('approved + hire FAILED without errorMessage → "unknown error" fallback', () => {
  const html = render({
    status: 'approved',
    hire: { state: 'FAILED', role: 'Writer' },
  });
  assert.match(html, /Hire failed: unknown error/);
});

// ── denied ────────────────────────────────────────────────────────────────

test('denied → denial footer + reason text', () => {
  const html = render({
    status: 'denied',
    approverLabel: 'Gabriel',
    reason: 'over budget for Q3',
    resolvedAt: new Date().toISOString(),
  });
  assert.doesNotMatch(html, />Approve</);
  assert.doesNotMatch(html, />Deny</);
  assert.match(html, /approval-footer-denied/);
  assert.match(html, /Denied/);
  assert.match(html, /over budget for Q3/);
  assert.match(html, /Denied · from Nomik/);
});

test('denied without reason → footer renders without crash', () => {
  const html = render({ status: 'denied', approverLabel: 'Gabriel' });
  assert.match(html, /approval-footer-denied/);
  // No leftover reason block when reason is undefined.
  assert.doesNotMatch(html, /whitespace-pre-wrap[^>]*>over budget/);
});

// ── invariants ────────────────────────────────────────────────────────────

test('invariant: approval id is rendered in the header regardless of state', () => {
  for (const s of [undefined, { status: 'pending' as const }, { status: 'approved' as const }, { status: 'denied' as const }]) {
    const html = render(s);
    assert.match(html, /a-test-1/);
  }
});

test('invariant: pending state ONLY renders Approve+Deny exactly once', () => {
  const html = render({ status: 'pending' });
  const approveCount = (html.match(/>Approve</g) || []).length;
  const denyCount = (html.match(/>Deny</g) || []).length;
  assert.equal(approveCount, 1);
  assert.equal(denyCount, 1);
});

// ── APPROVAL-FLOW-REDESIGN v0.3.0 — full 8-state lifecycle (D-AP-17) ─────

test('carrying-out → spinner footer + "Carrying out the action…", NO buttons', () => {
  const html = render({
    status: 'carrying-out',
    approverLabel: 'Gabriel',
    resolvedAt: new Date().toISOString(),
  });
  assert.doesNotMatch(html, />Approve</);
  assert.doesNotMatch(html, />Deny</);
  assert.match(html, /approval-footer-carrying-out/);
  assert.match(html, /Carrying out the action/);
  assert.match(html, /Carrying out · from Nomik/);
});

test('executed → green receipt + result preview, NO buttons', () => {
  const html = render({
    status: 'executed',
    approverLabel: 'Gabriel',
    resolvedAt: new Date().toISOString(),
    result: { messageId: 'gh-1', delivered: true },
  });
  assert.doesNotMatch(html, />Approve</);
  assert.doesNotMatch(html, />Deny</);
  assert.match(html, /approval-footer-executed/);
  assert.match(html, /Executed · from Nomik/);
  assert.match(html, /messageId/);
  assert.match(html, /bg-success\\?\/5/);
});

test('executed with string result → renders the raw string preview', () => {
  const html = render({
    status: 'executed',
    approverLabel: 'Gabriel',
    result: 'sent to 3 recipients',
  });
  assert.match(html, /sent to 3 recipients/);
});

test('failed → destructive receipt + failureDetail surfaced', () => {
  const html = render({
    status: 'failed',
    approverLabel: 'Gabriel',
    resolvedAt: new Date().toISOString(),
    failureDetail: 'upstream 503 from github',
  });
  assert.match(html, /approval-footer-failed/);
  assert.match(html, /Failed · from Nomik/);
  assert.match(html, /upstream 503 from github/);
  assert.match(html, /bg-destructive\\?\/5/);
});

test('expired → amber receipt + re-request hint, no approver line', () => {
  const html = render({
    status: 'expired',
    resolvedAt: new Date().toISOString(),
  });
  assert.match(html, /approval-footer-expired/);
  assert.match(html, /Expired · from Nomik/);
  assert.match(html, /Request a new approval if you still need this/);
  // Expired surfaces no approver — there isn't one.
  assert.doesNotMatch(html, /by the operator/);
  assert.match(html, /bg-warning\\?\/5/);
});

test('cancelled → destructive-tint receipt + reason if present', () => {
  const html = render({
    status: 'cancelled',
    resolvedAt: new Date().toISOString(),
    reason: 'agent retracted: needs more info',
  });
  assert.match(html, /approval-footer-cancelled/);
  assert.match(html, /Cancelled · from Nomik/);
  assert.match(html, /agent retracted: needs more info/);
  assert.match(html, /bg-destructive\\?\/5/);
});

test('header label covers every canonical status', () => {
  const cases: ApprovalLiveState['status'][] = [
    'pending', 'approved', 'denied', 'carrying-out', 'executed', 'failed', 'expired', 'cancelled',
  ];
  const expected: Record<ApprovalLiveState['status'], RegExp> = {
    'pending':      /Approval needed · from Nomik/,
    'approved':     /Approved · from Nomik/,
    'denied':       /Denied · from Nomik/,
    'carrying-out': /Carrying out · from Nomik/,
    'executed':     /Executed · from Nomik/,
    'failed':       /Failed · from Nomik/,
    'expired':      /Expired · from Nomik/,
    'cancelled':    /Cancelled · from Nomik/,
  };
  for (const status of cases) {
    const html = render({ status });
    assert.match(html, expected[status], `header for status=${status}`);
  }
});
