#!/usr/bin/env -S npx tsx --test
// runtime-api CostCapHardSubscriber hot-add (DEEP-AUDIT-2026-06-15 §1, P1-31). The cap-hard subscriber
// enumerated workspaces ONCE at boot, so a workspace created after runtime-api last started had no
// subscriber for its cost.cap.hard.<wsId> events → its agents kept spending past the WS3 hard cost
// cap until the next restart. This locks the hot-add path (mirror of CostConsumer.attachWorkspaceById):
//   - attachWorkspaceById before start() bails (boot enum reconciles), no subscribe.
//   - after start(), attachWorkspaceById subscribes the new workspace exactly once.
//   - a repeat (or a concurrent) attach for the same workspace is idempotent — no double-subscribe.
// Pure — fake NATS pool + db + handler, no infra.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CostCapHardSubscriber } from '../src/infrastructure/messaging/CostCapHardSubscriber';

function fakeSubscription() {
  return {
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    async *[Symbol.asyncIterator]() { /* yields nothing — the pump completes immediately */ },
    unsubscribe() {},
  };
}

function build(bootWorkspaceIds: string[] = []) {
  const counters = { poolGet: 0, subscribe: 0 };
  const subscribedSubjects: string[] = [];
  const nc = {
    subscribe(subject: string) {
      counters.subscribe++;
      subscribedSubjects.push(subject);
      return fakeSubscription();
    },
  };
  const pool = {
    async get(_workspaceId: string) {
      counters.poolGet++;
      return { connection: () => nc };
    },
  };
  const db = {
    async query() { return { rows: bootWorkspaceIds.map((id) => ({ id })) }; },
  };
  const handler = { async pauseWorkspaceAgents() {} };
  const warns: string[] = [];
  const logger = { info() {}, warn(msg: string) { warns.push(msg); }, error() {}, debug() {} };
  const sub = new CostCapHardSubscriber(db as never, pool as never, handler as never, logger as never);
  return { sub, counters, subscribedSubjects, warns };
}

test('attachWorkspaceById BEFORE start() bails — no subscribe (boot enum will reconcile)', async () => {
  const { sub, counters, warns } = build();
  await sub.attachWorkspaceById('11111111-1111-4111-8111-000000000001');
  assert.equal(counters.poolGet, 0, 'must not open a connection before start()');
  assert.equal(counters.subscribe, 0, 'must not subscribe before start()');
  assert.ok(warns.some((w) => w.includes('before start()')), 'warns that boot enum will reconcile');
});

test('after start(), attachWorkspaceById subscribes the new workspace exactly once', async () => {
  const { sub, counters, subscribedSubjects } = build([]); // boot enumerates zero workspaces
  await sub.start();
  assert.equal(counters.subscribe, 0, 'boot attached nothing');
  const ws = '22222222-2222-4111-8111-000000000002';
  await sub.attachWorkspaceById(ws);
  assert.equal(counters.poolGet, 1);
  assert.equal(counters.subscribe, 1);
  assert.deepEqual(subscribedSubjects, [`cost.cap.hard.${ws}`]);
  await sub.stop();
});

test('repeat attachWorkspaceById for the same workspace is idempotent — no double-subscribe', async () => {
  const { sub, counters } = build([]);
  await sub.start();
  const ws = '33333333-3333-4111-8111-000000000003';
  await sub.attachWorkspaceById(ws);
  await sub.attachWorkspaceById(ws); // repeat
  assert.equal(counters.subscribe, 1, 'second attach is a no-op');
  // Concurrent attaches for the same ws coalesce on the in-flight promise.
  const ws2 = '44444444-4444-4111-8111-000000000004';
  await Promise.all([sub.attachWorkspaceById(ws2), sub.attachWorkspaceById(ws2)]);
  assert.equal(counters.subscribe, 2, 'concurrent attaches for one ws produce exactly one more subscribe');
  await sub.stop();
});

test('boot start() attaches each enumerated workspace; a later hot-add of a boot ws is a no-op', async () => {
  const bootWs = '55555555-5555-4111-8111-000000000005';
  const { sub, counters } = build([bootWs]);
  await sub.start();
  assert.equal(counters.subscribe, 1, 'boot enumeration attached the one workspace');
  await sub.attachWorkspaceById(bootWs); // already attached at boot
  assert.equal(counters.subscribe, 1, 'hot-add of an already-attached workspace is a no-op');
  await sub.stop();
});
