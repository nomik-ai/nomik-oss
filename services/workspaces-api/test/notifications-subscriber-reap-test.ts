#!/usr/bin/env -S npx tsx --test
// workspaces-api NotificationsNatsSubscriber reap lifecycle (DEEP-AUDIT-2026-06-15 §1.2). The
// subscriber registered EventsBusPool.onAttach but no onDetach, so a reaped workspace's subscriptions
// leaked AND — worse — the `subsByWorkspace.has(...)` guard turned the eventual re-attach into a
// no-op, silently stopping in-app notifications FOREVER for any reaped-then-reopened workspace. This
// locks the symmetric teardown: reap unsubscribes the workspace's subs, and a later re-attach
// re-subscribes (notifications resume). Pure — fake pool + bus, no NATS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotificationsNatsSubscriber } from '../src/modules/notifications/infrastructure/NotificationsNatsSubscriber';

function fakeSub() {
  return {
    unsubscribed: false,
    unsubscribe(this: { unsubscribed: boolean }) { this.unsubscribed = true; },
    // Yields nothing → the subscriber's consume() loop ends immediately (no hanging handle).
    async *[Symbol.asyncIterator]() { /* empty */ },
  };
}

function fakeHarness() {
  let attachFn: ((wsId: string, bus: unknown) => void) | null = null;
  let detachFn: ((wsId: string) => void) | null = null;
  const allSubs: Array<ReturnType<typeof fakeSub>> = [];
  let subscribeCount = 0;
  const bus = {
    nc: { subscribe(_subject: string) { subscribeCount++; const s = fakeSub(); allSubs.push(s); return s; } },
  };
  const pool = {
    onAttach(fn: (wsId: string, bus: unknown) => void) { attachFn = fn; return () => { attachFn = null; }; },
    onDetach(fn: (wsId: string) => void) { detachFn = fn; return () => { detachFn = null; }; },
    entries() { return [][Symbol.iterator](); },
  };
  return {
    pool, allSubs,
    attach: (wsId: string) => attachFn?.(wsId, bus),
    detach: (wsId: string) => detachFn?.(wsId),
    get subscribeCount() { return subscribeCount; },
  };
}

test('reap unsubscribes the workspace subs AND a later re-attach re-subscribes (notifications resume)', async () => {
  const h = fakeHarness();
  const mod = { ingestEvent: async () => {} };
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sub = new NotificationsNatsSubscriber(mod as any, logger as any);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await sub.start({ eventsBusPool: h.pool as any });

  // First attach → one subscription per subscribed subject.
  h.attach('ws1');
  const perWs = h.subscribeCount;
  assert.ok(perWs >= 1, 'attach should subscribe at least one subject');
  const firstRound = [...h.allSubs];

  // Reap → every sub for this workspace must be unsubscribed (no leak).
  h.detach('ws1');
  assert.ok(firstRound.every((s) => s.unsubscribed), 'reap must unsubscribe the workspace subscriptions');

  // Re-open the SAME workspace → must re-subscribe (the bug: the has() guard made this a no-op).
  h.attach('ws1');
  assert.equal(h.subscribeCount, perWs * 2, 're-attach after reap must re-subscribe, not silently no-op');

  await sub.stop();
});
