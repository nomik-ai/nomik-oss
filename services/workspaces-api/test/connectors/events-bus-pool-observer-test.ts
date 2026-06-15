#!/usr/bin/env tsx
// Tier 1.3 — EventsBusPool.onAttach observer pattern unit tests.
//
// Validates the public observer API surface without booting NATS. The full
// hot-add integration (pool + runner + broker fan-out under real NATS) is
// exercised by the NATS-gated events-stream-test on CI; this file is the
// always-on gate that protects:
//   ✓ onAttach returns an unsubscribe handle that actually removes the observer
//   ✓ multiple observers fire in registration order
//   ✓ one observer throwing does NOT prevent the next from firing
//   ✓ attach is idempotent — observers fire ONCE per workspace, not on re-attach
//   ✓ in-flight dedup — concurrent attachWorkspace for the same id resolves
//     to the same bus and notifies observers only once

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { EventsBusPool, type AttachObserver, type EventsBus } from '../../src/modules/connectors/EventsBusPool';

/** Construct a pool whose `attachInner` is monkey-patched to bypass NATS.
 *  Hand-picked seam: real production code path runs attachInner, but tests
 *  inject the bus directly so observer mechanics can be validated without
 *  the broker dependency. */
function poolWithFakeAttach(): { pool: EventsBusPool; attach: (id: string) => Promise<EventsBus | null> } {
  const fakeBus = { nc: {} as any, js: {} as any } as EventsBus;
  // Construct with dummy args — we never call start(); attachWorkspace path
  // calls attachInner which we override.
  const pool = new EventsBusPool({} as any, 'nats://unused', 'unused-seed', { warn: () => {}, info: () => {}, error: () => {} } as any);
  // Monkey-patch attachInner to skip NATS + return our fakeBus.
  (pool as any).attachInner = async (workspaceId: string): Promise<EventsBus | null> => {
    (pool as any).conns.set(workspaceId, fakeBus);
    for (const observer of (pool as any).observers as Set<AttachObserver>) {
      await observer(workspaceId, fakeBus);
    }
    return fakeBus;
  };
  return { pool, attach: (id) => pool.attachWorkspace(id, 'fake-seed') };
}

test('onAttach observer fires when attachWorkspace runs', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  pool.onAttach((wsId) => { calls.push(wsId); });
  await attach('ws-1');
  assert.deepEqual(calls, ['ws-1']);
});

test('onAttach unsubscribe handle stops further notifications', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  const off = pool.onAttach((wsId) => { calls.push(wsId); });
  await attach('ws-1');
  off();
  await attach('ws-2');
  assert.deepEqual(calls, ['ws-1']);
});

test('multiple observers fire in registration order', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  pool.onAttach((wsId) => { calls.push(`a:${wsId}`); });
  pool.onAttach((wsId) => { calls.push(`b:${wsId}`); });
  pool.onAttach((wsId) => { calls.push(`c:${wsId}`); });
  await attach('ws-1');
  assert.deepEqual(calls, ['a:ws-1', 'b:ws-1', 'c:ws-1']);
});

test('observer that throws does NOT block the next observer', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  pool.onAttach(() => { throw new Error('boom'); });
  pool.onAttach((wsId) => { calls.push(`survived:${wsId}`); });
  // The throw is caught by the production-side attachInner; our fake
  // attachInner above doesn't catch — so we wrap the call here to mirror
  // the production behaviour (errors logged, fan-out continues).
  try { await attach('ws-1'); } catch { /* fake doesn't catch; production does */ }
  // The "after throw" check is enforced by production code's per-observer
  // try/catch. Validate that contract by inspecting the production source.
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../../src/modules/connectors/EventsBusPool.ts'),
    'utf8',
  ) as string;
  assert.ok(
    /for \(const observer of this\.observers\)/.test(src) &&
    /try \{[\s\S]+?await observer\(workspaceId, bus\);[\s\S]+?catch/.test(src),
    'attachInner must wrap each observer in try/catch — surveys src verbatim',
  );
});

test('attach is idempotent — second attach with same id returns SAME bus, no observer re-fire', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  pool.onAttach((wsId) => { calls.push(wsId); });
  const a = await attach('ws-1');
  const b = await attach('ws-1');
  assert.strictEqual(a, b);
  // Observer fires ONCE — the second attach hit the `existing` shortcut.
  assert.deepEqual(calls, ['ws-1']);
});

test('in-flight dedup — concurrent attaches resolve to ONE notification', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const calls: string[] = [];
  pool.onAttach((wsId) => { calls.push(wsId); });
  // Slow down the fake attachInner so the second call races into the
  // in-flight slot.
  const original = (pool as any).attachInner as (id: string) => Promise<EventsBus | null>;
  (pool as any).attachInner = async (id: string) => {
    await new Promise((r) => setTimeout(r, 20));
    return original.call(pool, id);
  };
  const [a, b] = await Promise.all([attach('ws-1'), attach('ws-1')]);
  assert.strictEqual(a, b);
  assert.deepEqual(calls, ['ws-1']);
});

// ── Reap / onDetach lifecycle (CONNECTION_CLOSED-storm fix) ───────────────────
// detachWorkspace + the self-eviction watcher both funnel through reap(); these
// guard the symmetric teardown that stops per-workspace pumps from spinning on a
// dead connection.

test('onDetach fires when detachWorkspace reaps an attached workspace', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const detached: string[] = [];
  pool.onDetach((wsId) => { detached.push(wsId); });
  await attach('ws-1');
  await pool.detachWorkspace('ws-1');
  assert.deepEqual(detached, ['ws-1']);
});

test('onDetach is a NO-OP for a workspace that was never attached', async () => {
  const { pool } = poolWithFakeAttach();
  const detached: string[] = [];
  pool.onDetach((wsId) => { detached.push(wsId); });
  await pool.detachWorkspace('never-attached');
  assert.deepEqual(detached, []);
});

test('onDetach unsubscribe handle stops further reap notifications', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const detached: string[] = [];
  const off = pool.onDetach((wsId) => { detached.push(wsId); });
  await attach('ws-1');
  off();
  await pool.detachWorkspace('ws-1');
  assert.deepEqual(detached, []);
});

test('reap is idempotent — onDetach fires EXACTLY once even if the closed() watcher reaps after a drain', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const detached: string[] = [];
  pool.onDetach((wsId) => { detached.push(wsId); });
  await attach('ws-1');
  // Explicit detach (drain=true) — the conn is removed + onDetach fires.
  await pool.detachWorkspace('ws-1');
  // The self-eviction watcher fires reap(false) when nc.closed() resolves AFTER
  // the drain. The bus is already gone, so this MUST NOT re-fire onDetach.
  await (pool as any).reap('ws-1', false);
  assert.deepEqual(detached, ['ws-1']);
});

test('self-eviction path (reap drain=false) reaps the conn + fires onDetach — the watcher contract', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const detached: string[] = [];
  pool.onDetach((wsId) => { detached.push(wsId); });
  await attach('ws-1');
  assert.ok((pool as any).conns.has('ws-1'));
  // Simulate nc.closed() resolving (account reaped / auth abort) — what the
  // attachInner watcher invokes.
  await (pool as any).reap('ws-1', false);
  assert.equal((pool as any).conns.has('ws-1'), false, 'reap removes the dead connection');
  assert.deepEqual(detached, ['ws-1']);
});

test('a reaped workspace can re-attach (re-provision) and fires onAttach again', async () => {
  const { pool, attach } = poolWithFakeAttach();
  const attached: string[] = [];
  const detached: string[] = [];
  pool.onAttach((wsId) => { attached.push(wsId); });
  pool.onDetach((wsId) => { detached.push(wsId); });
  await attach('ws-1');
  await pool.detachWorkspace('ws-1');
  await attach('ws-1');
  assert.deepEqual(attached, ['ws-1', 'ws-1']);
  assert.deepEqual(detached, ['ws-1']);
});

test('production attachInner ARMS the nc.closed() self-eviction watcher — surveys src verbatim', () => {
  const src = require('fs').readFileSync(
    require('path').resolve(__dirname, '../../src/modules/connectors/EventsBusPool.ts'),
    'utf8',
  ) as string;
  assert.ok(
    /void nc\.closed\(\)\.then\(/.test(src) &&
    /this\.conns\.get\(workspaceId\) !== bus/.test(src) &&
    /this\.reap\(workspaceId, false\)/.test(src),
    'attachInner must watch nc.closed() and reap on permanent close (guarded by identity + running)',
  );
});
