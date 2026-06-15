#!/usr/bin/env tsx
// next-UX P1 scoped messages — the per-viewer read-REDACTION (wiring/03 S2–S4).
//
// redactChannelMessageForViewer is the ONE function every FE-facing read seam (history, live WS,
// thread) maps its rows through, so the collapsed-placeholder shape lives in exactly one place.
// This locks the security edges: a non-recipient gets NO body/mentions/widget/trace and NO real
// recipient set (the redacted audience is visibleTo:[]); a recipient + the author get the row + the
// real audience (for the lockbar); channel-wide + system rows pass through untouched.
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:message-visibility

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactChannelMessageForViewer } from '../src/infrastructure/messaging/messageVisibility';
import type { ChannelMessage } from '../src/domain/messaging/Channel';

const scoped = (visibleTo: string[]): ChannelMessage => ({
  kind: 'chat',
  id: 'm1',
  channelId: 'channel.acme',
  from: 'agent-oracle',
  fromAlias: 'Oracle',
  mentions: [],
  content: 'Your Stripe balance is $42,000',
  timestamp: '2026-06-06T00:00:00.000Z',
  seq: 7,
  widget: { schema: 'nomik.widget.v1', blocks: [{ type: 'x' }] } as ChannelMessage['widget'],
  audience: { mode: 'scoped', visibleTo, reason: 'Oracle read YOUR personal Stripe', provenance: { connectorKind: 'stripe', boundPrincipalId: 'p-alice' } },
});

test('a recipient sees the FULL row + the real audience (lockbar)', () => {
  const out = redactChannelMessageForViewer(scoped(['p-alice', 'agent-oracle']), 'p-alice');
  assert.equal(out.content, 'Your Stripe balance is $42,000');
  assert.equal(out.audience?.visibleTo.includes('p-alice'), true);
  assert.equal(out.audience?.reason, 'Oracle read YOUR personal Stripe');
});

test('the author sees its own scoped message even if omitted from visibleTo', () => {
  const out = redactChannelMessageForViewer(scoped(['p-alice']), 'agent-oracle');
  assert.equal(out.content, 'Your Stripe balance is $42,000');
});

test('a NON-recipient gets the collapsed placeholder — no body/mentions/widget, redacted audience', () => {
  const out = redactChannelMessageForViewer(scoped(['p-alice', 'agent-oracle']), 'p-mallory');
  assert.equal(out.content, '', 'body MUST be stripped');
  assert.deepEqual(out.mentions, []);
  assert.equal((out as { widget?: unknown }).widget, undefined, 'widget MUST be stripped');
  assert.equal((out as { trace?: unknown }).trace, undefined);
  // The redacted audience reveals NOTHING about who can see it, but still flags the row as scoped.
  assert.equal(out.audience?.mode, 'scoped');
  assert.deepEqual(out.audience?.visibleTo, [], 'the real recipient set MUST NOT leak');
  assert.equal(out.audience?.reason, '');
  // Position + author preserved (dimmed-avatar affordance).
  assert.equal(out.from, 'agent-oracle');
  assert.equal(out.seq, 7);
  assert.equal(out.id, 'm1');
});

test('an anonymous viewer gets the placeholder for a scoped row', () => {
  const out = redactChannelMessageForViewer(scoped(['p-alice']), undefined);
  assert.equal(out.content, '');
});

test('channel-wide + pre-P1 rows pass through untouched (back-compat)', () => {
  const plain: ChannelMessage = { kind: 'chat', id: 'm2', channelId: 'c', from: 'bob', mentions: [], content: 'hi all', timestamp: 't' };
  assert.equal(redactChannelMessageForViewer(plain, 'anyone'), plain, 'no audience ⇒ identical reference');
});

test('system rows are never scoped — passthrough', () => {
  const sys = { kind: 'system', id: 's1', channelId: 'c', timestamp: 't', event: 'member_added', actorId: 'a' } as unknown as ChannelMessage;
  assert.equal(redactChannelMessageForViewer(sys, 'mallory'), sys);
});
