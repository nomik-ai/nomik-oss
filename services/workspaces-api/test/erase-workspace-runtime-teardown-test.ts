#!/usr/bin/env -S npx tsx --test
// workspaces-api GDPR-erase runtime teardown (DEEP-AUDIT-2026-06-15 §9 P1-20). Erasing a workspace
// (right-to-erasure) used to drop the PG rows + NATS account + file tree + tenant network WITHOUT
// telling runtime-api to terminate the workspace's running agent sandbox containers → they kept
// running with the about-to-be-deleted workspace's data mounted. The workspace-scoped twin of P1-15
// (agent delete). This locks the SOTA order + the GDPR-specific failure behavior:
//   terminate the runtime (Plane 0) → drop PG → drop NATS/files/network.
// Plus the design decision that DIFFERS from P1-15: a teardown failure does NOT abort the data
// erase — the legal obligation to purge PII outweighs a briefly-orphaned container whose backing
// volume + tenant network are being wiped in the same call; the failure is recorded in `notes` and
// the erase proceeds. Pure — stubbed db + runtime eraser, no infra.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresGdprRepository } from '../src/infrastructure/repositories/PostgresGdprRepository';

const WS = '402635a0-1111-4111-8111-000000000001'; // valid v4

function build(opts: { teardownThrows?: boolean; terminatedCount?: number } = {}) {
  const calls: string[] = [];
  const runtimeEraser = {
    erase: async () => {
      calls.push('runtime-terminate');
      if (opts.teardownThrows) throw new Error('runtime-api unreachable');
      const count = opts.terminatedCount ?? 2;
      return { terminated: Array.from({ length: count }, (_, i) => `sess-${i}`), count };
    },
  };
  // Fake DB: the PG drop is one transaction running 3 DELETEs; each returns rowCount 1 so the
  // workspace row count is non-zero (the controller's 404 gate is exercised elsewhere).
  const db = {
    transaction: async <T>(fn: (client: { query: () => Promise<{ rowCount: number }> }) => Promise<T>): Promise<T> => {
      calls.push('pg-transaction');
      return fn({ query: async () => ({ rowCount: 1 }) });
    },
  };
  const logger = { info: () => {}, warn: () => {}, error: () => {} };
  // (db, logger, natsEraser?, filesEraser?, networkEraser?, runtimeEraser?) — nats/files/network
  // left undefined (they record "not configured" notes; not under test here).
  const repo = new PostgresGdprRepository(
    db as never, logger as never, undefined, undefined, undefined, runtimeEraser as never,
  );
  return { repo, calls };
}

test('happy path: TERMINATE the runtime (Plane 0) strictly BEFORE the PG drop', async () => {
  const { repo, calls } = build({ terminatedCount: 3 });
  const summary = await repo.eraseWorkspace(WS);
  assert.deepEqual(calls, ['runtime-terminate', 'pg-transaction']); // teardown BEFORE pg
  assert.equal(summary.counts.runtimeSessionsTerminated, 3);
  assert.equal(summary.counts.workspaceRows, 1);
  assert.ok(!summary.notes.some((n) => n.includes('Runtime teardown failed')), 'no failure note on success');
});

test('teardown failure does NOT abort the data erase — record + PROCEED (GDPR > orphaned container)', async () => {
  const { repo, calls } = build({ teardownThrows: true });
  const summary = await repo.eraseWorkspace(WS);
  assert.ok(calls.includes('runtime-terminate'), 'teardown was attempted');
  assert.ok(calls.includes('pg-transaction'), 'PG drop STILL ran after teardown failed');
  assert.equal(summary.counts.runtimeSessionsTerminated, 0, 'no sessions counted when teardown failed');
  assert.equal(summary.counts.workspaceRows, 1, 'workspace data was erased regardless');
  assert.ok(
    summary.notes.some((n) => n.includes('Runtime teardown failed') && n.includes('operator alert')),
    'failure is recorded in notes for the operator',
  );
});

test('idempotent: no live sessions (count 0) → erase proceeds clean, no failure note', async () => {
  const { repo, calls } = build({ terminatedCount: 0 });
  const summary = await repo.eraseWorkspace(WS);
  assert.deepEqual(calls, ['runtime-terminate', 'pg-transaction']);
  assert.equal(summary.counts.runtimeSessionsTerminated, 0);
  assert.ok(!summary.notes.some((n) => n.includes('Runtime teardown failed')), 'count 0 is success, not failure');
});
