#!/usr/bin/env tsx
// 🟡 WS8 CHANNEL-INVITE gate — when an AGENT opens a channel and adds the workspace's humans,
// the operator gets a "X added you to #Y" bell + toast (operator-reported "I never get invited
// to this channel", 2026-06-11). This pins the two pure decisions that drive it:
//
//   classify(channel.member_added)  →  persist (class='mention', needs_judgment=true)
//   render(channel.member_added)    →  "Nomik added you to #goals-and-objectives" + {channelId} body
//
// The 'mention' class + the channelId body are the contract useOperatorNotifications relies on to
// toast + wire the "Open" click-through (apps/workspace-web .../hooks/useOperatorNotifications.ts).
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:notifications-channel-invite

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventEnvelope } from '@nomik/platform/events';
import { render } from '../src/modules/notifications/domain/render';
import { classify } from '../src/modules/notifications/domain/classifier';

const envelope = (): EventEnvelope => ({
  type: 'channel.member_added',
  class: 'mention',
  workspaceId: '00000000-0000-0000-0000-000000000000',
  actor: { type: 'agent', id: 'agent-nomik' },
  needs_judgment: true,
  priority: 'normal',
  emittedAt: new Date().toISOString(),
});

test('classify(channel.member_added) → persists as an in-app notification', () => {
  const decision = classify(envelope());
  assert.equal(decision.persist, true, 'a channel invite must land in the inbox');
  // Per-recipient out-of-band channel routing (push/email) moved to DeliveryDispatcher;
  // the classifier only decides persist Y/N now (RoutingDecision dropped `channels`).
  assert.match(decision.reason, /needs_judgment=true/);
});

test('render(channel.member_added) → "X added you to #Y" with a channelId body for the jump', () => {
  const r = render(envelope(), {
    addedByDisplayName: 'Nomik',
    channelTitle: 'goals-and-objectives',
    channelId: 'grp.5ecb8fd3',
  });
  assert.equal(r.title, 'Nomik added you to #goals-and-objectives');
  assert.ok(r.body, 'body must carry the channelId so the toast Open button can navigate');
  assert.deepEqual(JSON.parse(r.body), { channelId: 'grp.5ecb8fd3' });
});

test('render(channel.member_added) degrades gracefully when payload fields are missing', () => {
  const r = render(envelope(), {});
  assert.equal(r.title, 'An agent added you to a channel');
  assert.equal(r.body, undefined, 'no channelId → no body (toast still shows, just no Open jump)');
});
