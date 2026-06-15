#!/usr/bin/env tsx
// Unit test — channel-list sidebar liveness firehose signal.
//
// A channel an agent (e.g. Nomik) creates used to take up to 60s to show in the user's sidebar: the
// gateway published the `channel_created` SYSTEM row to the channel transcript only, and the global
// events firehose (`/api/sandbox/events`) dropped system rows (`if (message.kind === 'system') return`),
// so nothing told the browser to refetch its channel list — it waited on the 60s safety-net poll.
//
// The fix: `emitChannelMessage` now emits a membership-BLIND `kind: 'channel'` AgentEvent for every
// channel system row. This test pins the two properties that matter:
//   1. LIVENESS  — a system row emits exactly one firehose event, `kind: 'channel'`, carrying the
//      workspaceId (so the workspace-scoped events WS forwards it) + channelId + the system event name.
//   2. LEAK-SAFE — the events WS is workspace-GLOBAL (every member's socket, regardless of channel
//      membership), so the `channel` event MUST NOT carry the title, members/targetIds, or any body.
//      The FE reacts by refetching the server-membership-scoped list, which is the real tenant fence.
//   3. REGRESSION — a chat row still emits the `kind: 'message'` event (unchanged).
//
// Approach mirrors killswitch-bridge-test.ts: construct the gateway with a stub pool, tap the public
// `subscribeEvents`, and invoke the private `emitChannelMessage` directly via reflection.
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:channel-list-liveness

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NatsAgentMessagingGateway } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';
import type { AgentEvent } from '../src/domain/messaging/AgentEvent';
import type { ChatMessage, SystemMessage } from '../src/domain/messaging/Channel';

const WS = 'ws-liveness-1';
const CHANNEL = 'grp.alpha';
const ACTOR = 'agt-nomik';

function fakePool(workspaceId: string): any {
  const wsConn = {
    workspaceId,
    jetstream: () => ({ publish: async () => ({ seq: 1, duplicate: false }) }),
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
    connection: () => ({ publish: () => {} }),
    manager: () => ({}),
  };
  return { get: async () => wsConn };
}

function buildGateway() {
  const stub: any = {};
  const store: any = { getAlias: () => undefined };
  const db: any = { query: async () => ({ rows: [] }) };
  const gateway = new NatsAgentMessagingGateway(fakePool(WS), stub, store, stub, stub, db);
  // invalidatePreview hits a real local TTL cache; stub it so the test stays a pure emit assertion.
  (gateway as any).channels.invalidatePreview = () => {};

  const events: AgentEvent[] = [];
  const unsub = gateway.subscribeEvents((e) => events.push(e));
  const emit = (msg: ChatMessage | SystemMessage) =>
    (gateway as any).emitChannelMessage(WS, CHANNEL, msg);
  return { emit, events, unsub };
}

const systemRow = (event: SystemMessage['event'], extra: Partial<SystemMessage> = {}): SystemMessage => ({
  kind: 'system',
  id: 'sys-1',
  channelId: CHANNEL,
  timestamp: '2026-06-11T10:00:00.000Z',
  event,
  actorId: ACTOR,
  ...extra,
});

const chatRow = (): ChatMessage => ({
  kind: 'chat',
  id: 'chat-1',
  channelId: CHANNEL,
  from: ACTOR,
  mentions: [],
  content: 'hello',
  timestamp: '2026-06-11T10:00:01.000Z',
});

test('channel_created system row → exactly one membership-blind `channel` firehose event', () => {
  const { emit, events, unsub } = buildGateway();
  // A create row carries the would-be-leaky payload: founding members + the channel title.
  emit(systemRow('channel_created', { targetIds: ['agt-cfo', 'agt-cto'], detail: { title: 'Secret Project' } }));
  unsub();

  assert.equal(events.length, 1, 'one firehose event per system row');
  const ev = events[0];
  assert.equal(ev.kind, 'channel');
  assert.equal(ev.workspaceId, WS, 'workspaceId stamped so the per-workspace events WS forwards it');
  assert.equal(ev.channelId, CHANNEL);
  assert.equal(ev.event, 'channel_created', 'system event name rides for FE display/diagnostics');
  assert.equal(ev.ts, '2026-06-11T10:00:00.000Z');

  // LEAK-SAFETY — the workspace-global firehose must not carry the title, members, or any body.
  assert.equal(ev.detail, undefined, 'no detail (would leak the channel title to non-members)');
  const serialized = JSON.stringify(ev);
  assert.equal(serialized.includes('Secret Project'), false, 'channel title must not appear on the firehose');
  assert.equal(serialized.includes('agt-cfo'), false, 'member ids must not appear on the firehose');
  assert.equal(serialized.includes('targetIds'), false, 'targetIds must not ride the firehose');
});

test('every channel-mutation system row emits a `channel` event (rename/archive/membership)', () => {
  const cases: SystemMessage['event'][] = [
    'title_changed', 'archived', 'member_added', 'member_removed', 'member_joined', 'member_left', 'policy_changed',
  ];
  for (const event of cases) {
    const { emit, events, unsub } = buildGateway();
    emit(systemRow(event, { detail: { title: 'X' }, targetIds: ['agt-x'] }));
    unsub();
    assert.equal(events.length, 1, `${event} → one event`);
    assert.equal(events[0].kind, 'channel', `${event} → kind channel`);
    assert.equal(events[0].event, event);
    assert.equal(events[0].detail, undefined, `${event} must stay membership-blind`);
  }
});

test('chat row still emits a `message` event (no regression on the existing path)', () => {
  const { emit, events, unsub } = buildGateway();
  emit(chatRow());
  unsub();
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'message', 'chat posts continue to ride the firehose as `message`');
  assert.equal(events[0].channelId, CHANNEL);
});
