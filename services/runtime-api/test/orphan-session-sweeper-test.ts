#!/usr/bin/env node
// Unit-style test for OrphanSessionSweeper. The sweeper hits PG via
// `@nomik/platform/withSuperuserClient` (RLS-bypass — sandbox_sessions is
// FORCE'd RLS); we patch that module BEFORE importing the sweeper so the
// test can supply in-memory rows and capture writes.
//
// Branches covered:
//   T1 — empty active set → no work.
//   T2 — every session's container is alive → no terminations.
//   T3 — one orphan session → markTerminated UPDATE issued.
//   T4 — container has no id (mid-provisioning) → skipped, NOT terminated.
//   T5 — Docker probe throws → fail-CLOSED: session left alone, sweep continues.
//   T6 — concurrent sweepOnce() invocations short-circuit on inFlight.
//   T7 — SUPERUSER_DATABASE_URL effectively unset (withSuperuserClient returns
//        null) → sweeper degrades silently to 0 work.
//
// Run: tsx --test test/orphan-session-sweeper-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Per-test mutable state — reset by tests via reassignment.
type Row = { id: string; container_id: string | null };
let mockRows: Row[] = [];
let mockTerminated: string[] = [];
let mockSuperuserUnset = false;

// The platform dist re-exports each symbol via Object.defineProperty(getter).
// `platform.foo = stub` is a SILENT NO-OP against a getter-only property, so
// the SUT keeps reading the real implementation. Override via Object.defineProperty
// instead.
//
// Bind via runtime require — NOT `import * as platform`. TS's `__importStar`
// copies properties into a new object with `configurable: false`, so any
// subsequent `Object.defineProperty` throws "Cannot redefine property". The
// raw `require()` returns the original exports object whose descriptors carry
// `configurable: true` (preserved from the data-property assignment before the
// dist's getter conversion), which `defineProperty` can redefine in-place.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const platform = require('@nomik/platform') as Record<string, unknown>;
Object.defineProperty(platform, 'withSuperuserClient', {
  value: async (fn: (c: any) => Promise<unknown>) => {
    if (mockSuperuserUnset) return null;
    const client = {
      query: async (sql: string, params?: any[]) => {
        if (/UPDATE\s+sandbox\.sandbox_sessions/i.test(sql)) {
          const id = params?.[0];
          if (typeof id === 'string') mockTerminated.push(id);
          return { rows: [], rowCount: 1 };
        }
        if (/SELECT[\s\S]*FROM\s+sandbox\.sandbox_sessions/i.test(sql)) {
          return { rows: mockRows, rowCount: mockRows.length };
        }
        return { rows: [], rowCount: 0 };
      },
    };
    return fn(client);
  },
  writable: true,
  configurable: true,
  enumerable: true,
});

import { OrphanSessionSweeper } from '../src/application/services/OrphanSessionSweeper';

const silent = {
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
} as any;

function reset() {
  mockRows = [];
  mockTerminated = [];
  mockSuperuserUnset = false;
}

function stubContainers(opts: { aliveIds?: Set<string>; throwForId?: string }) {
  return {
    isContainerRunning: async (containerId: string) => {
      if (opts.throwForId && containerId === opts.throwForId) throw new Error('docker daemon unreachable');
      return opts.aliveIds?.has(containerId) ?? false;
    },
  } as any;
}

test('T1 — empty active set → no work', async () => {
  reset();
  const sweeper = new OrphanSessionSweeper(stubContainers({}), silent, { intervalMs: 0 });
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 0, terminated: 0, skipped: 0 });
  assert.equal(mockTerminated.length, 0);
});

test('T2 — every container alive → no terminations', async () => {
  reset();
  mockRows = [
    { id: 's1', container_id: 'container-1' },
    { id: 's2', container_id: 'container-2' },
  ];
  const sweeper = new OrphanSessionSweeper(
    stubContainers({ aliveIds: new Set(['container-1', 'container-2']) }),
    silent,
    { intervalMs: 0 },
  );
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 2, terminated: 0, skipped: 0 });
  assert.equal(mockTerminated.length, 0);
});

test('T3 — one orphan → markTerminated UPDATE issued', async () => {
  reset();
  mockRows = [
    { id: 'alive', container_id: 'container-live' },
    { id: 'orphan', container_id: 'container-dead' },
  ];
  const sweeper = new OrphanSessionSweeper(
    stubContainers({ aliveIds: new Set(['container-live']) }),
    silent,
    { intervalMs: 0 },
  );
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 2, terminated: 1, skipped: 0 });
  assert.deepEqual(mockTerminated, ['orphan']);
});

test('T4 — null containerId → skipped (mid-provisioning)', async () => {
  reset();
  mockRows = [{ id: 'mid', container_id: null }];
  const sweeper = new OrphanSessionSweeper(stubContainers({}), silent, { intervalMs: 0 });
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 1, terminated: 0, skipped: 1 });
  assert.equal(mockTerminated.length, 0);
});

test('T5 — Docker probe throws → fail-CLOSED, session left alone', async () => {
  reset();
  mockRows = [
    { id: 'a', container_id: 'flaky-container' },
    { id: 'b', container_id: 'container-dead' },
  ];
  const sweeper = new OrphanSessionSweeper(
    stubContainers({ throwForId: 'flaky-container', aliveIds: new Set() }),
    silent,
    { intervalMs: 0 },
  );
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 2, terminated: 1, skipped: 1 });
  assert.deepEqual(mockTerminated, ['b'], 'only the truly-dead session was terminated');
});

test('T6 — concurrent sweepOnce() short-circuits on inFlight', async () => {
  reset();
  mockRows = [{ id: 's', container_id: 'c' }];
  let resolveProbe!: () => void;
  const stalled = new Promise<void>((r) => { resolveProbe = r; });
  const slowContainers = {
    isContainerRunning: async () => { await stalled; return true; },
  } as any;
  const sweeper = new OrphanSessionSweeper(slowContainers, silent, { intervalMs: 0 });
  const first = sweeper.sweepOnce();
  const second = await sweeper.sweepOnce();
  assert.deepEqual(second, { checked: 0, terminated: 0, skipped: 0 }, 'second concurrent call returns empty result');
  resolveProbe();
  await first;
});

test('T7 — SUPERUSER_DATABASE_URL unset → silent no-op', async () => {
  reset();
  mockSuperuserUnset = true;
  const sweeper = new OrphanSessionSweeper(stubContainers({}), silent, { intervalMs: 0 });
  const r = await sweeper.sweepOnce();
  assert.deepEqual(r, { checked: 0, terminated: 0, skipped: 0 });
  assert.equal(mockTerminated.length, 0);
});
