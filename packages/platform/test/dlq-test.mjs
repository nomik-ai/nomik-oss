#!/usr/bin/env node
// Contract tests for the NATS DLQ helper + error classes.
//
// Verifies the Phase 3 SOTA correctness fix for F5 (poison-loop):
//   • RetryableError + PoisonError extend Error with the right shape
//   • DLQ subject derivation strips the t.<ws>. prefix correctly
//   • DLQ envelope schema is the documented shape (a downstream replayer
//     depends on this — schemaVersion + originalSubject + payloadB64)
//
// `publishToDlq` requires a live JetStream client; that integration is
// covered by the e2e harness. This file proves the helper's pure logic.
//
//   pnpm --filter @nomik/platform run test:dlq

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { RetryableError, PoisonError } from '@nomik/platform';

test('RetryableError exposes retryAfterMs (default 5s)', () => {
  const def = new RetryableError('transient db blip');
  assert.equal(def.name, 'RetryableError');
  assert.equal(def.message, 'transient db blip');
  assert.equal(def.retryAfterMs, 5000);
  assert.ok(def instanceof Error, 'must extend Error so try/catch works');
});

test('RetryableError honours custom retryAfterMs', () => {
  const custom = new RetryableError('slow downstream', 30_000);
  assert.equal(custom.retryAfterMs, 30_000);
});

test('PoisonError carries the reason for DLQ envelope', () => {
  const p = new PoisonError('schema version mismatch: expected v2 got v1');
  assert.equal(p.name, 'PoisonError');
  assert.equal(p.reason, 'schema version mismatch: expected v2 got v1');
  assert.equal(p.message, 'schema version mismatch: expected v2 got v1');
  assert.ok(p instanceof Error);
});

test('error classes are distinguishable via instanceof', () => {
  // The classifier in consumeJetStream relies on this — RetryableError must
  // not match PoisonError and vice versa.
  const r = new RetryableError('x');
  const p = new PoisonError('y');
  const plain = new Error('z');
  assert.ok(r instanceof RetryableError && !(r instanceof PoisonError), 'r is RetryableError');
  assert.ok(p instanceof PoisonError && !(p instanceof RetryableError), 'p is PoisonError');
  assert.ok(!(plain instanceof RetryableError) && !(plain instanceof PoisonError), 'plain Error is neither');
});

test('DLQ subject derivation strips t.<ws>. prefix from original subject', async () => {
  // We test the internal `deriveTail` indirectly via the wire contract: the
  // module exports publishToDlq which must build the subject `t.<ws>.dlq.<durable>.<tail>`.
  // We can verify by inspecting the function's output via a stub JetStream client.
  const captured = [];
  const stubJs = {
    publish: async (subject, _data, _opts) => {
      captured.push(subject);
      return { stream: 'AGENT_DLQ', seq: 1n };
    },
  };
  const { publishToDlq } = await import('@nomik/platform');
  const fakeMsg = {
    subject: 't.ws-abc.agents.inbox.agent-xyz',
    data: new Uint8Array([1, 2, 3]),
    info: { redeliveryCount: 3, streamSequence: 42 },
  };
  await publishToDlq({
    js: stubJs,
    workspaceId: 'ws-abc',
    durable: 'bridge_inbox_ingest',
    msg: fakeMsg,
    reason: 'max_deliver reached',
  });
  assert.equal(captured.length, 1);
  assert.equal(
    captured[0],
    't.ws-abc.dlq.bridge_inbox_ingest.agents_inbox_agent-xyz',
    'DLQ subject must be t.<ws>.dlq.<durable>.<tail-with-dots-replaced>',
  );
});

test('DLQ envelope schema matches replayer contract', async () => {
  let capturedData = null;
  const stubJs = {
    publish: async (_subject, data, _opts) => {
      capturedData = data;
      return { stream: 'AGENT_DLQ', seq: 1n };
    },
  };
  const { publishToDlq } = await import('@nomik/platform');
  const fakeMsg = {
    subject: 't.ws-xyz.agents.dm.agent-1.agent-2',
    data: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    info: { redeliveryCount: 5, streamSequence: 99 },
  };
  await publishToDlq({
    js: stubJs,
    workspaceId: 'ws-xyz',
    durable: 'bridge_channel_relay',
    msg: fakeMsg,
    reason: 'parse failure',
    cause: new TypeError('Expected object got string'),
  });
  assert.ok(capturedData);
  const decoded = JSON.parse(Buffer.from(capturedData).toString('utf8'));
  assert.equal(decoded.schemaVersion, 1, 'schemaVersion is the replayer contract');
  assert.equal(decoded.dlq.originalSubject, 't.ws-xyz.agents.dm.agent-1.agent-2');
  assert.equal(decoded.dlq.durable, 'bridge_channel_relay');
  assert.equal(decoded.dlq.workspaceId, 'ws-xyz');
  assert.equal(decoded.dlq.deliveries, 5);
  assert.equal(decoded.dlq.streamSequence, 99);
  assert.equal(decoded.dlq.reason, 'parse failure');
  assert.ok(decoded.dlq.cause, 'cause must be captured');
  assert.equal(decoded.dlq.cause.name, 'TypeError');
  assert.equal(decoded.dlq.cause.message, 'Expected object got string');
  // Binary-safe payload preservation — base64 must decode to the original bytes
  // so a replayer can reconstruct the message bit-exact.
  const replayed = Buffer.from(decoded.payloadB64, 'base64');
  assert.deepEqual(Array.from(replayed), [0xde, 0xad, 0xbe, 0xef], 'payload must round-trip');
});
