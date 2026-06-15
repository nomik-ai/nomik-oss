#!/usr/bin/env tsx
// Killswitch enforcement at `handleAgentChannelReply` (the NATS bridge).
//
// Agents inside containers write to NATS directly via their account-scoped connection,
// bypassing the workspaces-api/runtime-api HTTP routes that the platform middleware
// `requireWorkspaceActive` gates. This bridge is the consumer; the gate here is the
// last line of defense. When the workspace is paused: drop the durable write + emit
// ONE live-only system row (`event: 'paused_drop'`) so the operator's UI surfaces
// the suppressed write instead of silence.
//
// Test approach (mirrors `dm-agent-reply-persistence-test.ts`): construct the gateway
// with stubbed pool + stub `getKillswitch` via a fake db. Invoke
// `handleAgentChannelReply` via reflection. Assert:
//   - paused workspace → 0 JetStream publishes + 1 emit with `event: 'paused_drop'`
//   - active workspace → publish goes through normally (delegating to the dm-reply
//     persistence path covered by the sibling test)
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:killswitch-bridge

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NatsAgentMessagingGateway } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';
import type { Channel, Member } from '../src/domain/messaging/Channel';

// IMPORTANT: per-test unique WS_IDs. `getKillswitch` keeps a module-level 30s LRU
// keyed by workspaceId, so reusing the same id across tests bleeds the paused state
// from one assertion into the next. Each test calls `freshWsId()` to get its own.
let _wsSeq = 0;
const freshWsId = () => `ws-test-${Date.now()}-${++_wsSeq}-${Math.random().toString(36).slice(2, 8)}`;
const AGENT_ID = 'agt-oracle';
const HUMAN_ID = 'hum-operator';

function fakePool(workspaceId: string): { pool: any; published: Array<{ subject: string }> } {
  const published: Array<{ subject: string }> = [];
  const wsConn = {
    workspaceId,
    jetstream: () => ({
      publish: async (subject: string) => { published.push({ subject }); return { seq: published.length, duplicate: false }; },
    }),
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
    connection: () => ({ publish: () => {} }),
    manager: () => ({}),
  };
  return { pool: { get: async () => wsConn }, published };
}

function buildGateway(channel: Channel, killswitchPaused: boolean, workspaceId: string) {
  const { pool, published } = fakePool(workspaceId);
  const stub: any = {};
  const store: any = { getAlias: () => undefined };
  // Stub db to intercept `getKillswitch`'s query for the paused state. The platform
  // middleware does `SELECT killswitch_at, killswitch_reason FROM workspace.workspaces`.
  const db: any = {
    query: async (sql: string) => {
      if (sql.includes('killswitch_at')) {
        return { rows: [{ killswitch_at: killswitchPaused ? new Date() : null, killswitch_reason: killswitchPaused ? 'test-pause' : null }] };
      }
      return { rows: [] };
    },
  };
  const gateway = new NatsAgentMessagingGateway(pool, stub, store, stub, stub, db);
  gateway.recordHuman(HUMAN_ID, 'operator');
  (gateway as any).channels.resolveChannel = async () => channel;
  (gateway as any).resolveMentionsFor = async () => [];
  (gateway as any).tracker = { snapshot: () => undefined };

  const emitted: Array<{ channelId: string; message: any }> = [];
  (gateway as any).emitChannelMessage = (_wsId: string, channelId: string, message: any) => {
    emitted.push({ channelId, message });
  };

  return { gateway, published, emitted };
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

async function withOperator<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
  return operatorContext.run({ principalId: HUMAN_ID, principalName: 'operator', workspaceId }, fn);
}

test('paused workspace: bridge drops the durable write + emits a `paused_drop` system row', async () => {
  const workspaceId = freshWsId();
  const channel = dmChannel(AGENT_ID, HUMAN_ID);
  const { gateway, published, emitted } = buildGateway(channel, /* killswitchPaused */ true, workspaceId);

  await withOperator(workspaceId, async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'hello while paused', {});
  });

  assert.equal(published.length, 0, 'no JetStream publish must occur while paused');
  assert.equal(emitted.length, 1, 'exactly one live system row emitted');
  const sys = emitted[0].message;
  assert.equal(sys.kind, 'system');
  assert.equal(sys.event, 'paused_drop');
  assert.equal(sys.actorId, AGENT_ID);
  assert.equal(sys.detail?.reason, 'test-pause');
});

test('active workspace: bridge proceeds normally (no early-return)', async () => {
  const workspaceId = freshWsId();
  const channel = dmChannel(AGENT_ID, HUMAN_ID);
  const { gateway, published, emitted } = buildGateway(channel, /* killswitchPaused */ false, workspaceId);

  await withOperator(workspaceId, async () => {
    await (gateway as any).handleAgentChannelReply(channel.id, AGENT_ID, 'hello normally', {});
  });

  assert.equal(published.length, 1, 'normal DM publish goes through when not paused');
  assert.ok(published[0].subject.includes('agents.dm'), 'publish lands on dmSubject as the sibling test asserts');
  // The system row (paused_drop) MUST NOT fire on active workspaces.
  assert.equal(emitted.some((e) => e.message.event === 'paused_drop'), false);
});
