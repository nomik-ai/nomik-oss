#!/usr/bin/env tsx
// Regression test — INCIDENT-2026-05-28-AGENT-DM-REPLY-LOST-ON-REFRESH.
//
// Bug shape: handleAgentChannelReply (the NATS inbox→channel relay's terminal step) had no
// DM-aware branch. It unconditionally published agent replies on `channelSubject(channelId)`
// → AGENT_CHANNELS, but the DM READ path (ChannelService.getChannelMessages →
// ConversationService.getConversation) pulls from `dmSubject(a, b)` → AGENT_MESSAGES. Two
// streams, two subjects, no overlap for DMs → agent replies in DMs lived forever in a stream
// nobody read for that channel ID, and the live emit (synchronous, before the publish-await)
// made it LOOK successful until the operator refreshed the page.
//
// Fix: handleAgentChannelReply now branches on `channel.kind === 'dm'` and routes through
// `dmSubject(from, otherParty)` to AGENT_MESSAGES, mirroring postToChannel:1240.
//
// This test exercises handleAgentChannelReply directly with a stubbed NATS pool that records
// publish targets, then asserts:
//   - DM channel reply → publishes to `t.<ws>.agents.dm.<sorted>` (AGENT_MESSAGES) — NOT to
//     `t.<ws>.agents.channel.dm.<a>.<b>` (AGENT_CHANNELS). This is the exact bug class.
//   - Group channel reply → publishes to `t.<ws>.agents.channel.<id>` (smoke check: the existing
//     non-DM path keeps working).
//   - DM channel with malformed members (single-member self-DM) → falls back to channelSubject
//     and logs a warning rather than throwing.
//
// Why not a full HTTP roundtrip like channel-system-roundtrip-test.ts: the bug is on the
// AGENT-reply path, only reachable via the NATS inbox→channel relay consumer. Triggering it
// end-to-end requires either spawning a real agent (heavy — see agent-roundtrip-e2e-test.ts) or
// publishing directly to NATS with workspace credentials. This in-process test exercises the
// exact code path the bug lived in.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api run test:dm-agent-reply-persistence

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NatsAgentMessagingGateway } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';
import type { Channel, Member } from '../src/domain/messaging/Channel';

const WS_ID = 'ws-test-1234';
const AGENT_ID = 'agt-oracle';
const HUMAN_ID = 'hum-operator';

/** Build a fake WorkspaceNats that records every jetstream publish target. */
function fakePool(): { pool: any; published: Array<{ subject: string }> } {
  const published: Array<{ subject: string }> = [];
  const wsConn = {
    workspaceId: WS_ID,
    jetstream: () => ({
      publish: async (subject: string, _data: Uint8Array, _opts?: unknown) => {
        published.push({ subject });
        return { seq: published.length, duplicate: false };
      },
    }),
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
    connection: () => ({ publish: () => {} }),
    manager: () => ({}),
  };
  return {
    pool: { get: async (_ws: string) => wsConn },
    published,
  };
}

/** Construct a gateway with minimal stubs and patch its internals so we can drive
 *  handleAgentChannelReply directly. Every sub-service constructor in the gateway is inert
 *  (stores refs only — verified by reading their .ts files), so `{} as any` stubs are safe. */
function buildGateway(channel: Channel | null) {
  const { pool, published } = fakePool();
  const stub: any = {};
  // ChannelStore — only `getAlias` is reached from handleAgentChannelReply (via aliasOfId).
  // Returning undefined makes aliasOfId fall through to the durable persona name or id slice.
  const store: any = { getAlias: () => undefined };
  const gateway = new NatsAgentMessagingGateway(
    pool,
    stub /* sessionRepository */,
    store,
    stub /* containerService */,
    stub /* ptyService */,
    stub /* db */,
  );

  // Register the human + agent in the humans cache so isHuman()/aliasOf() classify correctly.
  // (No PG seed needed; recordHuman feeds the in-process map directly.)
  gateway.recordHuman(HUMAN_ID, 'operator');

  // Patch ChannelService.resolveChannel to return our fixture channel.
  (gateway as any).channels.resolveChannel = async () => channel;

  // Patch resolveMentionsFor: DMs have no mention cascade in the new branch; for group channels
  // we want an empty mention list so the cascade tail is a no-op.
  (gateway as any).resolveMentionsFor = async () => [];

  // Patch the activity tracker so snapshot() returns undefined (no trace embed) — the
  // ChannelMessage spread is conditional so this is fine.
  (gateway as any).tracker = { snapshot: () => undefined };

  // Patch emitChannelMessage to a no-op so we don't need a live emitter.
  (gateway as any).emitChannelMessage = () => {};

  // For the thread-broadcast path: routeThreadReply reads thread history + lead + live agents to
  // compute followers + wake-the-lead. Stub all three to return empty so the test focuses purely on
  // publish-target assertions, not delivery routing.
  (gateway as any).conversations.fetchSubject = async () => [];
  (gateway as any).channels.liveAgentIds = async () => new Set<string>();
  (gateway as any).channels.leadAgentId = async () => undefined;

  return { gateway, published };
}

const dmChannel = (a: string, b: string): Channel => ({
  id: `dm.${[a, b].sort().join('.')}`,
  kind: 'dm',
  title: 'DM',
  members: [
    { id: a, kind: a.startsWith('agt-') ? 'agent' : 'human' } as Member,
    { id: b, kind: b.startsWith('agt-') ? 'agent' : 'human' } as Member,
  ],
  policy: { maxFanout: 4 } as any,
  createdAt: new Date(0).toISOString(),
  createdBy: 'system',
});

const grpChannel = (cid: string, members: Member[]): Channel => ({
  id: cid,
  kind: 'group',
  title: 'group',
  members,
  policy: { maxFanout: 4 } as any,
  createdAt: new Date(0).toISOString(),
  createdBy: 'system',
});

function dmSubjectFor(ws: string, a: string, b: string): string {
  return `t.${ws}.agents.dm.${[a, b].sort().join('.')}`;
}

function channelSubjectFor(ws: string, channelId: string): string {
  return `t.${ws}.agents.channel.${channelId}`;
}

async function withOperator<T>(fn: () => Promise<T>): Promise<T> {
  return operatorContext.run(
    { principalId: HUMAN_ID, principalName: 'operator', workspaceId: WS_ID },
    fn,
  );
}

test('DM agent reply publishes to dmSubject (AGENT_MESSAGES) — NOT channelSubject (AGENT_CHANNELS)', async () => {
  const channel = dmChannel(AGENT_ID, HUMAN_ID);
  const { gateway, published } = buildGateway(channel);

  await withOperator(async () => {
    await (gateway as any).handleAgentChannelReply(
      channel.id,
      AGENT_ID,
      'hello back',
      {},
    );
  });

  assert.equal(published.length, 1, `exactly one publish expected for a non-threaded DM reply; got ${published.length}`);
  const subject = published[0].subject;

  const expectedDmSubject = dmSubjectFor(WS_ID, AGENT_ID, HUMAN_ID);
  const wrongChannelSubject = channelSubjectFor(WS_ID, channel.id);

  assert.equal(
    subject,
    expectedDmSubject,
    `DM agent reply MUST publish on dmSubject (${expectedDmSubject}) so the read path finds it. Got: ${subject}`,
  );
  assert.notEqual(
    subject,
    wrongChannelSubject,
    `DM agent reply MUST NOT publish on channelSubject (${wrongChannelSubject}) — that's the bug class (INCIDENT-2026-05-28).`,
  );
});

test('DM subject is order-independent (agent or human as sender produces same subject)', async () => {
  // Symmetry guarantee: dmSubject(a,b) === dmSubject(b,a) by sorted-pair construction.
  // The read path looks up by sorted pair, so the WRITE must be sort-order-stable too.
  const channel = dmChannel(AGENT_ID, HUMAN_ID);
  const { gateway, published } = buildGateway(channel);

  await withOperator(async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'reply A', {});
    await (gateway as any).handleAgentChannelReply(channel.id, HUMAN_ID, 'reply B', {});
  });

  assert.equal(published.length, 2);
  assert.equal(
    published[0].subject,
    published[1].subject,
    'both directions of a DM must publish on the same subject — read-path uses [a,b].sort()',
  );
});

test('Group channel reply still publishes on channelSubject (unchanged behavior, smoke check)', async () => {
  const channel = grpChannel('grp.team', [
    { id: AGENT_ID, kind: 'agent' } as Member,
    { id: HUMAN_ID, kind: 'human' } as Member,
  ]);
  const { gateway, published } = buildGateway(channel);

  await withOperator(async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'team reply', {});
  });

  assert.equal(published.length, 1);
  assert.equal(
    published[0].subject,
    channelSubjectFor(WS_ID, 'grp.team'),
    'group channel publish target unchanged by the DM fix (regression guard)',
  );
});

test('DM thread reply with broadcast=true: broadcast copy lands on dmSubject (sibling-bug audit)', async () => {
  // INCIDENT-2026-05-28 sibling bug — routeThreadReply unconditionally published the broadcast on
  // channelSubject(channel.id), which for a DM is `t.<ws>.agents.channel.dm.<a>.<b>` on
  // AGENT_CHANNELS. The main DM read path pulls from `t.<ws>.agents.dm.<sorted>` on AGENT_MESSAGES,
  // so a DM thread broadcast was lost on refresh — same bug class as the main-reply case, just on
  // the less-trafficked broadcast path. Fix: route DM broadcasts through dmSubject (mirrors the
  // operator-side branch in postToChannel:1255 which sends the broadcast via sendMessage).
  const channel = dmChannel(AGENT_ID, HUMAN_ID);
  const { gateway, published } = buildGateway(channel);

  await withOperator(async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'thread broadcast', {
      rootId: 'root-msg-1',
      broadcast: true,
    });
  });

  // Expected publishes for a DM thread broadcast:
  //   1. thread sub-subject  : t.<ws>.agents.channel.dm.<a>.<b>.t.<rootId>   (AGENT_CHANNELS)
  //   2. main DM transcript  : t.<ws>.agents.dm.<sorted>                      (AGENT_MESSAGES)  ← fixed
  // The bug-shape WRONG subject we must NOT see:
  //   ✗ t.<ws>.agents.channel.dm.<a>.<b>  (AGENT_CHANNELS) — invisible to the DM reader
  const sortedDm = [AGENT_ID, HUMAN_ID].sort().join('.');
  const expectedThreadSubject = `t.${WS_ID}.agents.channel.dm.${sortedDm}.t.root-msg-1`;
  const expectedDmBroadcastSubject = `t.${WS_ID}.agents.dm.${sortedDm}`;
  const wrongChannelSubject = `t.${WS_ID}.agents.channel.dm.${sortedDm}`;

  const subjects = published.map((p) => p.subject);
  assert.ok(
    subjects.includes(expectedThreadSubject),
    `thread sub-subject publish missing: expected ${expectedThreadSubject}, got [${subjects.join(', ')}]`,
  );
  assert.ok(
    subjects.includes(expectedDmBroadcastSubject),
    `DM broadcast MUST publish on dmSubject (${expectedDmBroadcastSubject}) so the main DM read picks it up. Got: [${subjects.join(', ')}]`,
  );
  assert.ok(
    !subjects.includes(wrongChannelSubject),
    `DM broadcast MUST NOT publish on channelSubject (${wrongChannelSubject}) — that's the sibling bug class.`,
  );
});

test('Group thread reply with broadcast=true: broadcast still lands on channelSubject (unchanged)', async () => {
  // Regression guard for the sibling fix: group/global threads MUST keep writing their broadcast
  // copy to channelSubject (where group readers pull from). The DM-aware branch only applies when
  // channel.kind === 'dm'.
  const channel = grpChannel('grp.team', [
    { id: AGENT_ID, kind: 'agent' } as Member,
    { id: HUMAN_ID, kind: 'human' } as Member,
  ]);
  const { gateway, published } = buildGateway(channel);

  await withOperator(async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'team thread broadcast', {
      rootId: 'root-grp-1',
      broadcast: true,
    });
  });

  const subjects = published.map((p) => p.subject);
  const expectedThreadSubject = `t.${WS_ID}.agents.channel.grp.team.t.root-grp-1`;
  const expectedChannelBroadcastSubject = `t.${WS_ID}.agents.channel.grp.team`;
  assert.ok(subjects.includes(expectedThreadSubject), `thread sub-subject publish missing: ${subjects.join(', ')}`);
  assert.ok(subjects.includes(expectedChannelBroadcastSubject), `group broadcast must stay on channelSubject; got: ${subjects.join(', ')}`);
});

test('DM channel with malformed members (single-member self-DM) falls back gracefully', async () => {
  // Defensive: a self-DM where channel.members lists only the sender is malformed (real DMs are
  // always 2 distinct parties). The fix logs a warning + falls through to channelSubject rather
  // than throwing or silently dropping. We assert no throw + at least one publish happens.
  const malformed: Channel = {
    id: `dm.${AGENT_ID}.${AGENT_ID}`,
    kind: 'dm',
    title: 'self-DM',
    members: [{ id: AGENT_ID, kind: 'agent' } as Member],
    policy: { maxFanout: 4 } as any,
    createdAt: new Date(0).toISOString(),
    createdBy: 'system',
  };
  const { gateway, published } = buildGateway(malformed);

  await withOperator(async () => {
    await assert.doesNotReject(
      (gateway as any).handleAgentChannelReply(malformed.id, AGENT_ID, 'lonely', {}),
      'malformed DM must not throw — the fallback path keeps the live emit alive for visibility',
    );
  });

  // Fallback publishes via channelSubject. This isn't the desired DM behavior, but it's the
  // explicit fallback (better than silent drop). The warn log is the operator signal.
  assert.equal(published.length, 1);
  assert.equal(published[0].subject, channelSubjectFor(WS_ID, malformed.id));
});
