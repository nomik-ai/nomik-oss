// Deterministic proof of the scoped-client leak REAPER (Database.ts): a scoped client that is
// acquired but NEVER released (the leak) is destroyed once it exceeds SCOPED_CLIENT_MAX_HOLD_MS,
// reclaiming the pool slot — so a hung/abandoned holder can't exhaust the pool and wedge it.
//
//   SUPERUSER_DATABASE_URL=… node --test packages/platform/test/scoped-reaper-test.mjs
//
// Env MUST be set before the dynamic import (the threshold is read at class-load).
process.env.SCOPED_CLIENT_MAX_HOLD_MS = '2500'; // tiny so the test is fast; reaper interval floors at 5s
process.env.SCOPED_CLIENT_TRACE = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const { Database } = await import('@nomik/platform');

const __dir = dirname(fileURLToPath(import.meta.url));
const url =
  process.env.SUPERUSER_DATABASE_URL ||
  (() => {
    // Fall back to the local workspaces-api superuser URL for a dev run.
    try {
      const env = readFileSync(resolve(__dir, '../../../services/workspaces-api/.env'), 'utf8');
      return (env.match(/^SUPERUSER_DATABASE_URL=(.+)$/m) || [])[1]?.trim().replace(/^"|"$/g, '');
    } catch { return undefined; }
  })();

const logger = { warn: (...a) => console.error('[warn]', ...a), error: () => {}, info: () => {}, debug: () => {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('reaper destroys a scoped client held past SCOPED_CLIENT_MAX_HOLD_MS, reclaiming the pool slot', async () => {
  assert.ok(url, 'need SUPERUSER_DATABASE_URL (or local workspaces-api/.env) to reach PG');
  const db = new Database({ url, maxConnections: 5 }, logger);

  // Leak one: acquire a scoped client and DO NOT release it (simulates a hung/abandoned holder).
  const leaked = await db.acquireScopedClient({ principalId: 'reaper-test' });
  const after = db.getPoolStats();
  assert.equal(after.totalCount, 1, 'one connection checked out');
  assert.equal(after.idleCount, 0, 'it is busy (checked out), not idle');

  // Wait past maxHold (2.5s) + the reaper interval (floored at 5s) + slack.
  await sleep(8000);

  const reclaimed = db.getPoolStats();
  // The reaper destroyed the over-held client → it is no longer counted by the pool.
  assert.equal(reclaimed.totalCount, 0, `reaper should have destroyed the leaked connection (was ${reclaimed.totalCount})`);

  // And the pool is usable again: a fresh scoped client can be acquired + released cleanly.
  const fresh = await db.acquireScopedClient({ principalId: 'reaper-test-2' });
  await db.releaseScopedClient(fresh);

  await db.close();
});
