#!/usr/bin/env tsx
// Unit tests — DlqDrainConsumer (self-healing).
//
// A channel reply that exhausts the relay consumer's redelivery budget is dead-lettered to
// AGENT_DLQ. For a self-orchestration platform, recovery must be SELF-HEALING — so this consumer
// RE-INJECTS the original inbox envelope onto its source subject (fresh msgID → bypasses the inbox
// dedup window; original id preserved → transcript/wake dedup still hold) so ChannelRelay reprocesses
// it with a fresh budget. Only after MAX_SELF_HEAL_REPLAYS does it fall back to a visible
// `delivery_failed` row (genuine poison).
//
// These tests pin: (a) first dead-letter → re-inject (no surface); (b) at the replay cap → surface
// (no re-inject); (c) non-channel dead-letter → neither; (d) malformed envelope → swallowed + acked
// (the drain can never loop).
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/dlq-drain-consumer-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DlqDrainConsumer } from '../src/infrastructure/messaging/DlqDrainConsumer';

const MAX_SELF_HEAL_REPLAYS = 5; // mirror the consumer's bound

interface MsgSpy {
  ack(): void;
  nak(ms?: number): void;
  ackCount: number;
  nakCount: number;
  info: { redeliveryCount: number; streamSequence: number };
  subject: string;
  data: Uint8Array;
}

function fakeDlqMsg(subject: string, envelope: unknown): MsgSpy {
  return {
    ackCount: 0,
    nakCount: 0,
    info: { redeliveryCount: 1, streamSequence: 1 },
    subject,
    data: new TextEncoder().encode(JSON.stringify(envelope)),
    ack() { this.ackCount++; },
    nak() { this.nakCount++; },
  };
}

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface Published { subject: string; payload: Uint8Array; opts: { msgID?: string } | undefined }

// Attach a DlqDrainConsumer over a faked NATS surface that yields exactly `msg`, capturing any
// re-injection publishes, then drain.
async function drainOne(consumer: DlqDrainConsumer, msg: MsgSpy): Promise<{ published: Published[] }> {
  const published: Published[] = [];
  async function* gen(): AsyncGenerator<MsgSpy> { yield msg; }
  const jsConsumer = { consume: async () => gen() };
  const js = {
    consumers: { get: async () => jsConsumer },
    publish: async (subject: string, payload: Uint8Array, opts: { msgID?: string }) => {
      published.push({ subject, payload, opts });
      return {};
    },
  };
  const jsm = { consumers: { add: async () => ({}) } };
  const ws = {
    workspaceId: 'ws-1',
    manager: () => jsm,
    jetstream: () => js,
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
  } as unknown as Parameters<DlqDrainConsumer['attach']>[0];

  await consumer.attach(ws);
  await waitFor(() => msg.ackCount > 0); // the drain always acks (never throws → no loop)
  return { published };
}

function channelRelayEnvelope(channelId: string, inbox: Record<string, unknown>) {
  return {
    schemaVersion: 1,
    dlq: {
      originalSubject: `t.ws-1.agents.inbox.channel.${channelId}`,
      durable: 'bridge_channel_relay',
      workspaceId: 'ws-1',
      reason: 'unclassified cause exhausted max_deliver (5)',
    },
    payloadB64: Buffer.from(JSON.stringify(inbox)).toString('base64'),
  };
}

test('first dead-letter SELF-HEALS — re-injects the original onto its inbox subject (no surface)', async () => {
  let surfaced = false;
  const consumer = new DlqDrainConsumer(async () => { surfaced = true; });
  // channelId carries dots (grp.<uuid>) — the marker-split must preserve them in the re-inject subject.
  const inbox = { from: 'agent-1', content: 'the reply', to: 'channel.grp.abc123', id: 'm1' };
  const msg = fakeDlqMsg('t.ws-1.dlq.bridge_channel_relay.agents_inbox_channel_grp_abc123', channelRelayEnvelope('grp.abc123', inbox));

  const { published } = await drainOne(consumer, msg);

  assert.equal(published.length, 1, 'exactly one re-injection');
  assert.equal(published[0].subject, 't.ws-1.agents.inbox.channel.grp.abc123', 're-injected onto the ORIGINAL inbox subject (dots preserved)');
  assert.equal(published[0].opts?.msgID, 'dlqreplay:m1:1', 'fresh msgID bypasses the inbox dedup window; carries the attempt');
  const replay = JSON.parse(new TextDecoder().decode(published[0].payload));
  assert.equal(replay.id, 'm1', 'envelope id preserved (so transcript/wake dedup still hold)');
  assert.equal(replay._dlqReplayAttempt, 1, 'attempt counter incremented + stamped');
  assert.equal(replay.content, 'the reply', 'original content re-injected verbatim');
  assert.equal(surfaced, false, 'no visible failure on a healable dead-letter');
  assert.equal(msg.ackCount, 1);
});

test('at the replay cap it stops healing and SURFACES delivery_failed (genuine poison)', async () => {
  let surfaced: { channelId: string; detail: { from: string; reason: string; attempts: number } } | null = null;
  const consumer = new DlqDrainConsumer(async (channelId, detail) => { surfaced = { channelId, detail }; });
  const inbox = { from: 'agent-1', content: 'the reply', to: 'channel.global', id: 'm9', _dlqReplayAttempt: MAX_SELF_HEAL_REPLAYS };
  const msg = fakeDlqMsg('t.ws-1.dlq.bridge_channel_relay.agents_inbox_channel_global', channelRelayEnvelope('global', inbox));

  const { published } = await drainOne(consumer, msg);

  assert.equal(published.length, 0, 'no further re-injection once the self-heal budget is exhausted');
  assert.ok(surfaced, 'poison surfaces a visible row');
  assert.equal(surfaced!.channelId, 'global');
  assert.equal(surfaced!.detail.from, 'agent-1');
  assert.equal(surfaced!.detail.attempts, MAX_SELF_HEAL_REPLAYS);
  assert.equal(msg.ackCount, 1);
});

test('non-channel dead-letter neither heals nor surfaces (own truth store)', async () => {
  let surfaced = false;
  const consumer = new DlqDrainConsumer(async () => { surfaced = true; });
  const env = {
    schemaVersion: 1,
    dlq: { originalSubject: 't.ws-1.agents.board.task.updated', durable: 'board_task_projector', workspaceId: 'ws-1', reason: 'x' },
    payloadB64: Buffer.from('{}').toString('base64'),
  };
  const msg = fakeDlqMsg('t.ws-1.dlq.board_task_projector.agents_board_task_updated', env);

  const { published } = await drainOne(consumer, msg);

  assert.equal(published.length, 0);
  assert.equal(surfaced, false);
  assert.equal(msg.ackCount, 1);
});

test('malformed DLQ envelope is swallowed + acked (drain can never loop)', async () => {
  let surfaced = false;
  const consumer = new DlqDrainConsumer(async () => { surfaced = true; });
  const msg = fakeDlqMsg('t.ws-1.dlq.bridge_channel_relay.x', {});
  msg.data = new TextEncoder().encode('{ not json'); // force a hard parse error

  const { published } = await drainOne(consumer, msg);

  assert.equal(published.length, 0);
  assert.equal(surfaced, false);
  assert.equal(msg.ackCount, 1, 'a processing failure still acks — never throws, never re-DLQs');
});
