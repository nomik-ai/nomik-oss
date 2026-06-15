#!/usr/bin/env tsx
// Regression test — NatsAgentMessagingGateway.answerAsk CAS conflict branch (Phase 15).
//
// Bug class: when two operators click the same `ask_user` widget concurrently, both reads
// see status='pending' and both attempt the kv.update with the same revision. One wins; the
// other's update throws. The catch must (1) re-read the now-resolved entry, (2) return
// {changed:false, status:'already_resolved'}, and (3) NOT publish a duplicate user_answer
// envelope to the asker's inbox (publish lives AFTER kv.update in the happy path, so a thrown
// update naturally skips it — this test pins that wiring so a future refactor doesn't move
// the publish above the CAS).
//
// Why this test: code review of the Phase 15 commit (2026-05-31) found no isolated coverage
// for the conflict branch. The integration path is reached only via two near-simultaneous
// HTTP clicks against the resolve endpoint, which is expensive to stage. This in-process
// test drives answerAsk directly with a kv stub that fails the CAS write.
//
// Run:
//   pnpm --filter @agentworkspace/runtime-api exec tsx --test test/answer-ask-cas-conflict-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { NatsAgentMessagingGateway } from '../src/infrastructure/messaging/NatsAgentMessagingGateway';
import { operatorContext } from '../src/infrastructure/messaging/operatorContext';

const WS_ID = 'ws-cas-test';
const ASK_ID = 'ask-deadbeef';
const ASKER_AGENT = 'agt-oracle';
const ASKER_THREAD = 'thread-xyz';
const OPERATOR = 'hum-operator';

/** A minimal KV stub: scripted get queue + update that throws (CAS conflict). */
function buildKvStub(initialPending: Record<string, unknown>, refreshedResolved: Record<string, unknown>) {
  const sc = new TextEncoder();
  const dec = new TextDecoder();
  let getCallCount = 0;
  let updateCalls = 0;
  return {
    get: async (_key: string) => {
      getCallCount += 1;
      const payload = getCallCount === 1 ? initialPending : refreshedResolved;
      return { value: sc.encode(JSON.stringify(payload)), revision: BigInt(getCallCount), operation: 'PUT' };
    },
    update: async (_key: string, _value: Uint8Array, _revision: bigint) => {
      updateCalls += 1;
      throw new Error('wrong last sequence: 7'); // matches NATS KV CAS-conflict error shape
    },
    _stats: () => ({ getCallCount, updateCalls }),
    _dec: dec,
  };
}

function buildGateway(kvStub: ReturnType<typeof buildKvStub>): {
  gateway: NatsAgentMessagingGateway;
  publishedSubjects: string[];
} {
  const publishedSubjects: string[] = [];
  const pool: any = {
    get: async () => ({
      workspaceId: WS_ID,
      jetstream: () => ({
        publish: async (subject: string) => {
          publishedSubjects.push(subject);
          return { seq: publishedSubjects.length, duplicate: false };
        },
      }),
      sc: { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) },
      connection: () => ({ publish: () => {} }),
      manager: () => ({}),
    }),
  };
  const stub: any = {};
  const store: any = { getAlias: () => undefined };
  const gateway = new NatsAgentMessagingGateway(pool, stub, store, stub, stub, stub);
  (gateway as any).kv = { asks: async () => kvStub };
  return { gateway, publishedSubjects };
}

test('answerAsk: CAS conflict on update → returns already_resolved, NO duplicate publish', async () => {
  const pendingAsk = {
    askId: ASK_ID,
    askerAgentId: ASKER_AGENT,
    askerThread: ASKER_THREAD,
    status: 'pending',
  };
  const resolvedAsk = {
    ...pendingAsk,
    status: 'answered',
    answer: { value: 'yes', by: 'someone-else-who-clicked-first', at: 1700000000000 },
  };
  const kv = buildKvStub(pendingAsk, resolvedAsk);
  const { gateway, publishedSubjects } = buildGateway(kv);

  const result = await operatorContext.run(
    { principalId: OPERATOR, principalName: 'qa', workspaceId: WS_ID },
    () => gateway.answerAsk(ASK_ID, 'no', false, OPERATOR),
  );

  // Status must reflect the LOSER's view — already_resolved (someone else won the CAS).
  assert.equal(result.changed, false, 'CAS-loser must return changed=false');
  assert.equal(result.status, 'already_resolved', 'CAS-loser surfaces already_resolved, not answered/declined');
  assert.equal(result.askerAgentId, ASKER_AGENT);
  assert.equal(result.thread, ASKER_THREAD);

  // The kv stub recorded: 1 update attempt + 2 gets (initial + refresh after conflict).
  const stats = kv._stats();
  assert.equal(stats.updateCalls, 1, 'update is attempted exactly once before catching the conflict');
  assert.equal(stats.getCallCount, 2, 'get is called twice: initial read + refresh-after-conflict');

  // CRITICAL: no user_answer envelope was published — only the CAS WINNER publishes. Pinning
  // this prevents a future refactor from hoisting the publish above the kv.update catch.
  assert.deepEqual(publishedSubjects, [], 'CAS-loser MUST NOT publish a duplicate user_answer envelope');
});
