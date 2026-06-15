#!/usr/bin/env tsx
// Unit tests — StuckAgentReviver + ConnectorActivationPublisher.
//
// Fake NATS bus + fake EventsBusPool + fake reconciler so the tests run
// without a real broker. Covers:
//   - Publisher emits the right envelope shape on the right subject
//   - Publisher's best-effort safety: a null bus / throwing publish doesn't
//     propagate (createConnection must never fail because of a NATS hiccup)
//   - Reviver subscribes per-workspace on existing attachments + onAttach
//   - Reviver decodes envelope and calls reconcileWorkspace
//   - Cross-workspace defense: an event for workspace B delivered on
//     workspace A's subscription is rejected (defense in depth)
//   - Malformed JSON is logged + ignored, not propagated
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:stuck-agent-reviver

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StringCodec } from 'nats';

import {
  ConnectorActivationPublisher,
  connectorActivatedSubject,
} from '../src/modules/connectors/ConnectorActivationPublisher';
import {
  ConnectorRevocationPublisher,
  connectorRevokedSubject,
} from '../src/modules/connectors/ConnectorRevocationPublisher';
import { StuckAgentReviver } from '../src/application/services/StuckAgentReviver';
import type { ReconcileResult, StuckAgentReconciler } from '../src/application/services/StuckAgentReconciler';
import type { EventsBus, EventsBusPool } from '../src/modules/connectors/EventsBusPool';

const sc = StringCodec();

const silentLogger: any = {
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
};

// ── Fake NATS connection (records publishes + drives async iterator) ──────

interface RecordedPublish { subject: string; data: Uint8Array }

function makeFakeBus(workspaceId: string, opts: { throwOnPublish?: boolean } = {}): {
  bus: EventsBus;
  published: RecordedPublish[];
  emit(subject: string, data: Uint8Array): void;
  closeAllSubs(): void;
} {
  const published: RecordedPublish[] = [];
  type Push = (msg: { subject: string; data: Uint8Array } | null) => void;
  const subQueues = new Map<string, Push[]>();

  const nc: any = {
    publish(subject: string, data: Uint8Array) {
      if (opts.throwOnPublish) throw new Error('boom');
      published.push({ subject, data });
    },
    subscribe(subject: string) {
      return {
        [Symbol.asyncIterator]() {
          const buffer: Array<{ subject: string; data: Uint8Array }> = [];
          const pushers: Push[] = [];
          const list = subQueues.get(subject) ?? [];
          list.push((msg) => {
            if (msg === null) {
              // signal end
              while (pushers.length) pushers.shift()!(null);
              return;
            }
            const w = pushers.shift();
            if (w) w(msg);
            else buffer.push(msg);
          });
          subQueues.set(subject, list);
          return {
            async next(): Promise<IteratorResult<{ subject: string; data: Uint8Array }>> {
              if (buffer.length) return { value: buffer.shift()!, done: false };
              return await new Promise((resolve) => {
                pushers.push((msg) => {
                  if (msg === null) resolve({ value: undefined as any, done: true });
                  else resolve({ value: msg, done: false });
                });
              });
            },
          };
        },
        unsubscribe() {
          const list = subQueues.get(subject);
          if (list) for (const p of list) p(null);
          subQueues.delete(subject);
        },
      };
    },
  };

  const bus: EventsBus = { nc, js: undefined as any };
  return {
    bus,
    published,
    emit(subject, data) {
      const list = subQueues.get(subject);
      if (!list) return;
      for (const p of list) p({ subject, data });
    },
    closeAllSubs() {
      for (const list of subQueues.values()) {
        for (const p of list) p(null);
      }
      subQueues.clear();
    },
  };
}

class FakePool implements Pick<EventsBusPool, 'getBus' | 'onAttach' | 'onDetach' | 'entries'> {
  private buses = new Map<string, EventsBus>();
  private observers = new Set<(wsId: string, bus: EventsBus) => void | Promise<void>>();
  private detachObservers = new Set<(wsId: string) => void | Promise<void>>();
  attach(wsId: string, bus: EventsBus): void {
    this.buses.set(wsId, bus);
    for (const fn of this.observers) void fn(wsId, bus);
  }
  /** Reap a workspace — mirrors EventsBusPool.detachWorkspace's observer fan-out. */
  detach(wsId: string): void {
    this.buses.delete(wsId);
    for (const fn of this.detachObservers) void fn(wsId);
  }
  async getBus(wsId: string): Promise<EventsBus | null> { return this.buses.get(wsId) ?? null; }
  onAttach(fn: (wsId: string, bus: EventsBus) => void | Promise<void>): () => void {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }
  onDetach(fn: (wsId: string) => void | Promise<void>): () => void {
    this.detachObservers.add(fn);
    return () => this.detachObservers.delete(fn);
  }
  entries(): Array<[string, EventsBus]> { return Array.from(this.buses.entries()); }
}

class FakeReconciler implements Pick<StuckAgentReconciler, 'reconcileWorkspace'> {
  public calls: string[] = [];
  public next: ReconcileResult | Error = { attempted: 1, succeeded: 1, failed: 0 };
  async reconcileWorkspace(workspaceId: string): Promise<ReconcileResult> {
    this.calls.push(workspaceId);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

// ── ConnectorActivationPublisher tests ────────────────────────────────────

test('Publisher: emits envelope on t.<wsId>.connector.activated', async () => {
  const ws = 'ws-A';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus);

  const pub = new ConnectorActivationPublisher(pool as any, silentLogger);
  await pub.publish({ workspaceId: ws, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', tierDetected: 'Tier 4' });

  assert.equal(fake.published.length, 1);
  assert.equal(fake.published[0].subject, `t.${ws}.connector.activated`);
  const env = JSON.parse(sc.decode(fake.published[0].data));
  assert.equal(env.schema, 'nomik.connector.activated.v1');
  assert.equal(env.workspaceId, ws);
  assert.equal(env.bindingId, 'b-1');
  assert.equal(env.kind, 'anthropic');
  assert.equal(env.authMode, 'api_key');
  assert.equal(env.tierDetected, 'Tier 4');
  assert.ok(typeof env.activatedAt === 'string');
});

test('Publisher: null bus → silent no-op (best-effort)', async () => {
  const pool = new FakePool();
  // No attach — getBus returns null.
  const pub = new ConnectorActivationPublisher(pool as any, silentLogger);
  // Should not throw.
  await pub.publish({ workspaceId: 'ws-missing', bindingId: 'b-1', kind: 'openai', authMode: 'api_key' });
});

test('Publisher: bus.publish() throwing → caught + logged, never propagates', async () => {
  const ws = 'ws-flaky';
  const fake = makeFakeBus(ws, { throwOnPublish: true });
  const pool = new FakePool();
  pool.attach(ws, fake.bus);
  const pub = new ConnectorActivationPublisher(pool as any, silentLogger);
  // Critical: createConnection must NEVER fail because of a NATS hiccup.
  await pub.publish({ workspaceId: ws, bindingId: 'b-1', kind: 'google', authMode: 'api_key' });
});

test('Publisher: connectorActivatedSubject builds the canonical subject', () => {
  assert.equal(connectorActivatedSubject('00000000-0000-0000-0000-000000000001'),
    't.00000000-0000-0000-0000-000000000001.connector.activated');
});

// ── ConnectorRevocationPublisher tests ────────────────────────────────────
// Sibling of activation publisher — fires on binding DELETE so the
// mcp-agent-server's connectors-registry hot-reload drops the revoked
// binding's <kind>.<action> MCP tools. Same best-effort safety contract.

test('RevocationPublisher: emits envelope on t.<wsId>.connector.revoked', async () => {
  const ws = 'ws-A';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus);

  const pub = new ConnectorRevocationPublisher(pool as any, silentLogger);
  await pub.publish({ workspaceId: ws, bindingId: 'b-1', kind: 'anthropic' });

  assert.equal(fake.published.length, 1);
  assert.equal(fake.published[0].subject, `t.${ws}.connector.revoked`);
  const env = JSON.parse(sc.decode(fake.published[0].data));
  assert.equal(env.schema, 'nomik.connector.revoked.v1');
  assert.equal(env.workspaceId, ws);
  assert.equal(env.bindingId, 'b-1');
  assert.equal(env.kind, 'anthropic');
  assert.ok(typeof env.revokedAt === 'string');
});

test('RevocationPublisher: null bus → silent no-op (best-effort)', async () => {
  const pool = new FakePool();
  const pub = new ConnectorRevocationPublisher(pool as any, silentLogger);
  // Must not throw — revokeBinding must NEVER fail because of a NATS hiccup.
  await pub.publish({ workspaceId: 'ws-missing', bindingId: 'b-1', kind: 'openai' });
});

test('RevocationPublisher: bus.publish() throwing → caught + logged, never propagates', async () => {
  const ws = 'ws-flaky';
  const fake = makeFakeBus(ws, { throwOnPublish: true });
  const pool = new FakePool();
  pool.attach(ws, fake.bus);
  const pub = new ConnectorRevocationPublisher(pool as any, silentLogger);
  await pub.publish({ workspaceId: ws, bindingId: 'b-1', kind: 'google' });
});

test('RevocationPublisher: connectorRevokedSubject builds the canonical subject', () => {
  assert.equal(connectorRevokedSubject('00000000-0000-0000-0000-000000000001'),
    't.00000000-0000-0000-0000-000000000001.connector.revoked');
});

// ── StuckAgentReviver tests ───────────────────────────────────────────────

test('Reviver: subscribes to existing pool attachments at start()', async () => {
  const ws = 'ws-existing';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus); // attached BEFORE reviver starts
  const reconciler = new FakeReconciler();

  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  // Emit a valid event on the workspace's subject.
  const env = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));

  // Async drain — let the consumer loop pick it up.
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(reconciler.calls, [ws]);
  reviver.stop();
  fake.closeAllSubs();
});

test('Reviver: subscribes to workspaces attached AFTER start() via onAttach', async () => {
  const pool = new FakePool();
  const reconciler = new FakeReconciler();
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  // Attach a workspace AFTER the reviver started.
  const ws = 'ws-late';
  const fake = makeFakeBus(ws);
  pool.attach(ws, fake.bus);

  const env = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-x', kind: 'openai', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(reconciler.calls, [ws]);
  reviver.stop();
  fake.closeAllSubs();
});

test('Reviver: a reaped workspace (onDetach) drops its subscription — later events are NOT reconciled', async () => {
  const ws = 'ws-reaped';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus);
  const reconciler = new FakeReconciler();
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  // Reap the workspace (NATS account deleted by the teardown sweeper, or the
  // connection self-evicted) — onDetach must unsubscribe this workspace.
  pool.detach(ws);

  // A stale event on the (now-unsubscribed) subject must be ignored, not
  // reconciled against a dead connection.
  const env = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-z', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(reconciler.calls, [], 'reaped workspace must not reconcile on stale events');
  reviver.stop();
  fake.closeAllSubs();
});

test('Reviver: cross-workspace defense — event with wrong workspaceId is dropped', async () => {
  const wsA = 'ws-A', wsB = 'ws-B';
  const fakeA = makeFakeBus(wsA);
  const pool = new FakePool();
  pool.attach(wsA, fakeA.bus);
  const reconciler = new FakeReconciler();
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  // Emit on WS-A's subject but with WS-B in the body — must be rejected.
  const env = { schema: 'nomik.connector.activated.v1', workspaceId: wsB, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fakeA.emit(connectorActivatedSubject(wsA), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // reconcileWorkspace MUST NOT have been called — the cross-workspace
  // envelope was the only event delivered.
  assert.deepEqual(reconciler.calls, []);
  reviver.stop();
  fakeA.closeAllSubs();
});

test('Reviver: malformed JSON is ignored, subsequent events still process', async () => {
  const ws = 'ws-mixed';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus);
  const reconciler = new FakeReconciler();
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  // Bad JSON first.
  fake.emit(connectorActivatedSubject(ws), sc.encode('not json'));
  // Good event second.
  const good = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(good)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(reconciler.calls, [ws]);
  reviver.stop();
  fake.closeAllSubs();
});

test('Reviver: idempotent re-attach — subscribing the same ws twice is a no-op', async () => {
  const ws = 'ws-dup';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus); // count=1
  // Re-attach the same ws (e.g., observer fires twice) — reviver should
  // skip the duplicate subscribe.
  pool.attach(ws, fake.bus);
  const reconciler = new FakeReconciler();
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  const env = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // ONE call, not two — duplicate subscribe would have queued two consumers
  // and double-fired reconcileWorkspace.
  assert.equal(reconciler.calls.length, 1);
  reviver.stop();
  fake.closeAllSubs();
});

test('Reviver: reconcileWorkspace error is caught, subscription stays alive', async () => {
  const ws = 'ws-throws';
  const fake = makeFakeBus(ws);
  const pool = new FakePool();
  pool.attach(ws, fake.bus);
  const reconciler = new FakeReconciler();
  reconciler.next = new Error('agents-api down');
  const reviver = new StuckAgentReviver(pool as any, reconciler as any, silentLogger);
  reviver.start();

  const env = { schema: 'nomik.connector.activated.v1', workspaceId: ws, bindingId: 'b-1', kind: 'anthropic', authMode: 'api_key', activatedAt: new Date().toISOString() };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  // Reset to success and emit again — subscription must still be live.
  reconciler.next = { attempted: 0, succeeded: 0, failed: 0 };
  fake.emit(connectorActivatedSubject(ws), sc.encode(JSON.stringify(env)));
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(reconciler.calls.length, 2);
  reviver.stop();
  fake.closeAllSubs();
});
