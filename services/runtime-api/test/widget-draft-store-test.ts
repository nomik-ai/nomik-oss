#!/usr/bin/env tsx
// Unit tests — WidgetDraftStore (two-way binding Phase 1). Locks the merge-on-write + get + clear
// lifecycle against a fake Map-backed KV (the NATS bucket is plumbing; the MERGE is the logic, and a
// regression there would silently drop the operator's in-progress fields the agent reads).
//
// Run: pnpm --filter @agentworkspace/runtime-api run test:widget-draft

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WidgetDraftStore } from '../src/infrastructure/messaging/WidgetDraftStore';

// Minimal Map-backed stand-in for the KvBucketFactory + its KV bucket (get/put/delete).
function fakeKvFactory() {
  const store = new Map<string, Uint8Array>();
  const bucket = {
    async get(key: string) { const v = store.get(key); return v ? { value: v } : null; },
    async put(key: string, value: Uint8Array) { store.set(key, value); },
    async delete(key: string) { store.delete(key); },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { widgetDrafts: async (_ws: string) => bucket } as any;
}

test('upsert MERGES field deltas across calls (it does not replace)', async () => {
  const s = new WidgetDraftStore(fakeKvFactory());
  await s.upsert('ws1', 'w1', { name: 'Ada' }, 100);
  const merged = await s.upsert('ws1', 'w1', { email: 'a@x.io' }, 200);
  assert.deepEqual(merged.fields, { name: 'Ada', email: 'a@x.io' });
  assert.equal(merged.updatedAt, 200);
  const got = await s.get('ws1', 'w1');
  assert.deepEqual(got?.fields, { name: 'Ada', email: 'a@x.io' });
});

test('a later value for the same field wins (last-write-wins per field)', async () => {
  const s = new WidgetDraftStore(fakeKvFactory());
  await s.upsert('ws1', 'w1', { name: 'Ada' }, 100);
  const m = await s.upsert('ws1', 'w1', { name: 'Grace' }, 200);
  assert.equal(m.fields.name, 'Grace');
});

test('get returns null for an unknown widget', async () => {
  const s = new WidgetDraftStore(fakeKvFactory());
  assert.equal(await s.get('ws1', 'nope'), null);
});

test('clear deletes the draft (lifecycle DELETE — clear-on-submit)', async () => {
  const s = new WidgetDraftStore(fakeKvFactory());
  await s.upsert('ws1', 'w1', { name: 'Ada' }, 100);
  await s.clear('ws1', 'w1');
  assert.equal(await s.get('ws1', 'w1'), null);
});

test('a dot-bearing widget id (e.g. connect.gmail.x) round-trips via key sanitization', async () => {
  // NATS KV keys cannot contain '.'; the store sanitizes, and upsert+get use the SAME key, so it
  // round-trips. (Guards the keying that lets the agent read by the same id it posted with.)
  const s = new WidgetDraftStore(fakeKvFactory());
  await s.upsert('ws1', 'connect.gmail.x', { a: 1 }, 100);
  const got = await s.get('ws1', 'connect.gmail.x');
  assert.deepEqual(got?.fields, { a: 1 });
});
