#!/usr/bin/env tsx
// Unit tests — consumeJetStream per-message error-handling backstop.
//
// Regression lock for the 2026-06-14 silent-message-loss incident: an agent's
// channel reply was acked to the agent ("Sent … id:…") but never appeared in the
// readable feed. Root cause — the durable ChannelRelay consumer's handler threw a
// PLAIN Error (a transient pg "Client was closed and is not queryable" from a
// metadata read while the per-workspace PG client was recycled mid-handler), and
// consumeJetStream's backstop ACKED it, permanently dropping the message before the
// durable AGENT_CHANNELS write landed.
//
// The fix: an UNCLASSIFIED error now FAILS SAFE — nak/redeliver, bounded by
// max_deliver, then DLQ at the cap. A message the handler could not prove is poison
// is NEVER acked-and-dropped. These tests pin every outcome of that classifier.
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/consume-jetstream-backstop-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeliverPolicy } from 'nats';
import { RetryableError, PoisonError } from '@nomik/platform';
import { consumeJetStream } from '../src/infrastructure/messaging/consumeJetStream';

// ── fake JetStream surface ──────────────────────────────────────────────────
// consumeJetStream only touches ws.manager() (consumers.add), ws.jetstream()
// (consumers.get + publish, the latter used by the DLQ helper), and per-message
// m.ack()/m.nak()/m.info. We fake exactly that — no live NATS.

interface MsgSpy {
  ack(): void;
  nak(ms?: number): void;
  ackCount: number;
  nakCount: number;
  nakedMs: number | null | undefined;
  info: { redeliveryCount: number; streamSequence: number };
  subject: string;
  data: Uint8Array;
}

function fakeMsg(redeliveryCount = 0): MsgSpy {
  return {
    ackCount: 0,
    nakCount: 0,
    nakedMs: undefined,
    info: { redeliveryCount, streamSequence: 1 },
    subject: 't.ws-1.agents.channel.global',
    data: new Uint8Array(),
    ack() { this.ackCount++; },
    nak(ms?: number) { this.nakCount++; this.nakedMs = ms ?? null; },
  };
}

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Drive consumeJetStream with a single message + handler; resolve once the
// classifier has acted (ack or nak observed). `onPublish` captures DLQ publishes.
async function runOne(
  handler: (m: MsgSpy) => Promise<void>,
  msg: MsgSpy,
  onPublish?: (subject: string) => void,
): Promise<void> {
  async function* gen(): AsyncGenerator<MsgSpy> { yield msg; }
  const consumer = { consume: async () => gen() };
  const js = {
    consumers: { get: async () => consumer },
    publish: async (subject: string) => { onPublish?.(subject); return {}; },
  };
  const jsm = { consumers: { add: async () => ({}) } };
  const ws = {
    workspaceId: 'ws-1',
    manager: () => jsm,
    jetstream: () => js,
    sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
  } as unknown as Parameters<typeof consumeJetStream>[0]['ws'];

  await consumeJetStream({
    ws,
    stream: 'AGENT_INBOX',
    durable: 'test_durable',
    filterSubject: 't.*.agents.inbox.>',
    deliverPolicy: DeliverPolicy.All,
    label: 'test',
    handleMessage: handler as unknown as (m: import('nats').JsMsg) => Promise<void>,
  });
  await waitFor(() => msg.ackCount + msg.nakCount > 0);
}

// ── the regression lock ─────────────────────────────────────────────────────

test('unclassified handler error NAKs (redeliver) and does NOT ack-drop', async () => {
  const msg = fakeMsg(1); // 1-based deliveryCount — first delivery = 1
  await runOne(async () => { throw new Error('Client was closed and is not queryable'); }, msg);
  assert.equal(msg.nakCount, 1, 'unclassified error must nak for redelivery');
  assert.equal(msg.ackCount, 0, 'unclassified error must NEVER be acked-and-dropped (the incident)');
  assert.equal(msg.nakedMs, 5_000, 'first retry uses the base backoff (5000·2^(1-1))');
});

test('RetryableError NAKs with its own backoff', async () => {
  const msg = fakeMsg(0);
  await runOne(async () => { throw new RetryableError('transient blip', 1234); }, msg);
  assert.equal(msg.nakCount, 1);
  assert.equal(msg.nakedMs, 1234);
  assert.equal(msg.ackCount, 0);
});

test('unclassified error backs off exponentially across redeliveries (in-band outage recovery)', async () => {
  const msg = fakeMsg(3); // 3rd delivery: base 5000ms * 2^(3-1) = 20000ms (5s→10s→20s progression)
  await runOne(async () => { throw new Error('pg still recycling'); }, msg);
  assert.equal(msg.nakCount, 1);
  assert.equal(msg.nakedMs, 20_000, 'unclassified backoff grows exponentially with the 1-based delivery count');
  assert.equal(msg.ackCount, 0);
});

test('unclassified error at the max_deliver cap DLQs + acks (no infinite loop)', async () => {
  const msg = fakeMsg(4); // default maxDeliver=5 → cap fires at redeliveryCount >= 4
  let dlq: string | null = null;
  await runOne(async () => { throw new Error('still broken'); }, msg, (s) => { dlq = s; });
  assert.ok(dlq && /\.dlq\./.test(dlq), 'at the cap the message is DLQd, not silently dropped');
  assert.equal(msg.ackCount, 1, 'acks after DLQ to break the redelivery loop');
  assert.equal(msg.nakCount, 0);
});

test('PoisonError DLQs + acks immediately (deterministic — redelivery cannot help)', async () => {
  const msg = fakeMsg(0);
  let dlq: string | null = null;
  await runOne(async () => { throw new PoisonError('unparseable'); }, msg, (s) => { dlq = s; });
  assert.ok(dlq && /\.dlq\./.test(dlq));
  assert.equal(msg.ackCount, 1);
  assert.equal(msg.nakCount, 0);
});

test('successful handler acks', async () => {
  const msg = fakeMsg(0);
  await runOne(async () => { /* ok */ }, msg);
  assert.equal(msg.ackCount, 1);
  assert.equal(msg.nakCount, 0);
});
