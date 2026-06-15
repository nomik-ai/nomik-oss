#!/usr/bin/env tsx
// Unit-style test for WorkspaceTeardownSweeper. The sweeper reconciles
// `workspace.workspaces` against 4 runtime planes: tenant Docker networks,
// sandbox containers, NATS account JWTs, and JetStream account dirs.
//
// The SUT imports `nats` + `@nomik/platform` at module top-level and
// lazy-requires `dockerode` inside helper methods. We pre-populate the CJS
// require.cache for `nats` + `dockerode` BEFORE importing the SUT so the
// hoisted nats import resolves to our stub; we then mutate the `@nomik/platform`
// namespace (same pattern as `orphan-session-sweeper-test.ts`).
//
// Branches covered:
//   T1 — SUPERUSER_DATABASE_URL unset (`withSuperuserClient` → null) → all zeros.
//   T2 — empty live + no orphan resources → all zeros, no docker/nats calls.
//   T3 — orphan tenant network removed; live network preserved.
//   T4 — orphan sandbox container removed; live container preserved.
//   T5 — NATS account sub-sweep: SYS pubkey filtered out of $SYS.REQ.CLAIMS.DELETE.
//   T6 — JetStream sub-sweep removes orphan dir; SYS-pubkey dir preserved.
//   T7 — concurrent sweepOnce() short-circuits on inFlight.
//   T8 — retention: a workspace archived BEYOND the grace window has its NATS
//        account + JetStream dir reaped; one archived WITHIN the grace (still
//        reversible via /unarchive) and any active workspace are preserved.
//
// Run: tsx --test test/workspace-teardown-sweeper-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

// ───────────────────────────────────────────────────────────────────────────
// Mutable state shared across every mock.
// ───────────────────────────────────────────────────────────────────────────
type PgRow = { id: string; nats_account_public_key: string | null; is_archived?: boolean; archived_age_secs?: number };
type SandboxSessionRow = { sandbox_id: string; workspace_id: string };
type Net = { Name: string };
type Container = { Id: string; Names: string[]; Labels?: Record<string, string> };

const mock: {
  superuserUnset: boolean;
  pgRows: PgRow[];
  pgRowsAtRevalidation: PgRow[] | null;
  sandboxSessionRows: SandboxSessionRow[];
  networks: Net[];
  containers: Container[];
  networkEndpoints: Map<string, string[]>;
  removedNetworks: string[];
  removedContainers: string[];
  natsRequests: Array<{ subject: string; payload: string }>;
  natsResponse: { code: number };
  natsConnectThrows: boolean;
  execResponses: Map<string, string>;
  execCalls: string[];
  encodeDeletePayloads: string[][];
} = {
  superuserUnset: false,
  pgRows: [],
  pgRowsAtRevalidation: null,
  sandboxSessionRows: [],
  networks: [],
  containers: [],
  networkEndpoints: new Map(),
  removedNetworks: [],
  removedContainers: [],
  natsRequests: [],
  natsResponse: { code: 200 },
  natsConnectThrows: false,
  execResponses: new Map(),
  execCalls: [],
  encodeDeletePayloads: [],
};

function reset() {
  mock.superuserUnset = false;
  mock.pgRows = [];
  mock.pgRowsAtRevalidation = null;
  mock.sandboxSessionRows = [];
  mock.networks = [];
  mock.containers = [];
  mock.networkEndpoints = new Map();
  mock.removedNetworks = [];
  mock.removedContainers = [];
  mock.natsRequests = [];
  mock.natsResponse = { code: 200 };
  mock.natsConnectThrows = false;
  mock.execResponses = new Map();
  mock.execCalls = [];
  mock.encodeDeletePayloads = [];
}

// ───────────────────────────────────────────────────────────────────────────
// `nats` require interceptor. The SUT imports `connect`, `credsAuthenticator`,
// `StringCodec` at module top-level — those are bound when the SUT is loaded,
// so we must replace `nats` BEFORE the SUT is required below. Done via
// Module._resolveFilename so the hoisted top-of-file `import` hits our stub.
// (dockerode and execInNatsContainer are method-overridden on the instance
// in build() — they're lazy-required / lazy-called so don't need this hook.)
// ───────────────────────────────────────────────────────────────────────────
const MOCK_NATS_PATH = '__MOCK_NATS__';
const origResolveFilename = (Module as any)._resolveFilename;
(Module as any)._resolveFilename = function (request: string, parent: unknown, ...rest: unknown[]) {
  if (request === 'nats') return MOCK_NATS_PATH;
  return origResolveFilename.call(this, request, parent, ...rest);
};

const fakeSC = {
  encode: (s: string) => new TextEncoder().encode(s),
  decode: (b: Uint8Array) => new TextDecoder().decode(b),
};
const fakeNatsConnection = {
  request: async (subject: string, payload: Uint8Array) => {
    const str = new TextDecoder().decode(payload);
    mock.natsRequests.push({ subject, payload: str });
    return { data: fakeSC.encode(JSON.stringify({ data: mock.natsResponse })) };
  },
  drain: async () => {},
};
require.cache[MOCK_NATS_PATH] = {
  id: MOCK_NATS_PATH,
  filename: MOCK_NATS_PATH,
  loaded: true,
  children: [],
  paths: [],
  exports: {
    connect: async () => {
      if (mock.natsConnectThrows) throw new Error('NATS connect fails');
      return fakeNatsConnection;
    },
    credsAuthenticator: (_creds: Uint8Array) => ({}),
    StringCodec: () => fakeSC,
  },
} as unknown as NodeModule;

// Fake dockerode constructor used by build()'s instance-method override of
// `dockerodeLazy`. Shape mirrors the surface the SUT actually uses:
// listNetworks, listContainers, getNetwork(name).{inspect,disconnect,remove},
// getContainer(id).remove.
const fakeDockerCtor = function () {
  return {
    listNetworks: async () => mock.networks,
    listContainers: async () => mock.containers,
    getNetwork: (name: string) => ({
      inspect: async () => ({
        Containers: Object.fromEntries((mock.networkEndpoints.get(name) ?? []).map((cid) => [cid, { Name: cid }])),
      }),
      disconnect: async () => {},
      remove: async () => { mock.removedNetworks.push(name); },
    }),
    getContainer: (id: string) => ({
      remove: async () => { mock.removedContainers.push(id); },
    }),
  };
};

// ───────────────────────────────────────────────────────────────────────────
// @nomik/platform namespace override. Use runtime require (not `import`) so
// the override completes BEFORE the SUT is loaded — TS hoists every
// top-of-file `import` to the very top of the emitted CJS.
//
// The dist platform re-exports each symbol via Object.defineProperty getter
// (no setter), so `platform.foo = stub` is a silent no-op. We must redefine
// each property with a writable data descriptor.
// ───────────────────────────────────────────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-require-imports
const platform = require('@nomik/platform') as Record<string, unknown>;
function override(name: string, value: unknown) {
  Object.defineProperty(platform, name, { value, writable: true, configurable: true, enumerable: true });
}
override('withSuperuserClient', async (fn: (c: any) => Promise<unknown>) => {
  if (mock.superuserUnset) return null;
  const client = {
    query: async (sql: string, params?: any[]) => {
      // confirmOrphans() re-validation: candidate pubkeys still protected
      // (non-archived OR archived within grace). Honour the predicate the real
      // SQL applies so the TOCTOU guard is exercised. `pgRowsAtRevalidation`
      // (when set) models a workspace that committed AFTER the initial
      // fetchLiveSets snapshot — the race this guard closes (T9).
      if (/WHERE\s+nats_account_public_key\s*=\s*ANY/i.test(sql)) {
        const candidates: string[] = params?.[0] ?? [];
        const retentionSecs: number = params?.[1] ?? Number.POSITIVE_INFINITY;
        const source = mock.pgRowsAtRevalidation ?? mock.pgRows;
        const rows = source
          .filter((r) => !!r.nats_account_public_key && candidates.includes(r.nats_account_public_key))
          .filter((r) => r.is_archived !== true || (r.archived_age_secs ?? 0) < retentionSecs)
          .map((r) => ({ nats_account_public_key: r.nats_account_public_key }));
        return { rows, rowCount: rows.length };
      }
      if (/FROM\s+workspace\.workspaces/i.test(sql)) {
        return { rows: mock.pgRows, rowCount: mock.pgRows.length };
      }
      if (/FROM\s+sandbox\.sandbox_sessions/i.test(sql)) {
        return { rows: mock.sandboxSessionRows, rowCount: mock.sandboxSessionRows.length };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return fn(client);
});
override('generateUser', async () => ({ creds: 'fake-creds' }));
override('publicKeyFromSeed', (_seed: string) => 'SYS_PUBKEY');
override('encodeDeleteRequest', async (_op: string, pks: readonly string[]) => {
  const arr = [...pks];
  mock.encodeDeletePayloads.push(arr);
  return JSON.stringify({ accounts: arr });
});
override('systemClaimsUserPermissions', () => ({}));
override('natsConnectionDefaults', () => ({}));
override('captureException', () => {});

// Now safe to load the SUT — must also be a runtime require for the same
// reason as the platform namespace above.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { WorkspaceTeardownSweeper } = require('../src/application/services/WorkspaceTeardownSweeper') as typeof import('../src/application/services/WorkspaceTeardownSweeper');

const silent = {
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
} as any;

function build(opts: ConstructorParameters<typeof WorkspaceTeardownSweeper>[1] = {}) {
  const sweeper = new WorkspaceTeardownSweeper(silent, {
    intervalMs: 0,
    operatorSeed: 'SO_TEST',
    systemAccountSeed: 'SA_TEST',
    natsContainerName: 'fake-nats',
    // Pin the monitoring URL to an unreachable port so the two fetch()-based
    // paths (listKnownAccountPubkeys' /accountz preferred-source + the new
    // warnOnStreamBloat /jsz check) deterministically fail and fall back to the
    // overridden execInNatsContainer — otherwise a dev broker live on :8222
    // would feed real account pubkeys into the sub-sweeps and skew assertions.
    natsMonitorUrl: 'http://127.0.0.1:9',
    ...opts,
  });
  // dockerodeLazy + execInNatsContainer hit Node-side resources (Docker socket,
  // NATS broker). Override them on the instance so the sub-sweeps exercise
  // their orphan-detection logic deterministically. Same shape as a real
  // dockerode handle / a real `docker exec` stdout reader.
  (sweeper as any).dockerodeLazy = () => new (fakeDockerCtor as any)();
  (sweeper as any).execInNatsContainer = async (cmd: string[]) => {
    const key = cmd.join(' ');
    mock.execCalls.push(key);
    if (!mock.execResponses.has(key)) return null;
    return mock.execResponses.get(key);
  };
  return sweeper;
}

test('T1 — SUPERUSER_DATABASE_URL unset → silent no-op', async () => {
  reset();
  mock.superuserUnset = true;
  const r = await build().sweepOnce();
  assert.deepEqual(r, {
    networks: { checked: 0, removed: 0, skipped: 0 },
    sandboxes: { checked: 0, removed: 0, skipped: 0 },
    natsAccounts: { checked: 0, removed: 0, skipped: 0 },
    jsData: { checked: 0, removed: 0, skipped: 0 },
  });
  assert.equal(mock.execCalls.length, 0);
});

test('T2 — empty live + no orphan resources → all zeros', async () => {
  reset();
  mock.pgRows = [];
  mock.networks = [];
  mock.containers = [];
  // execInNatsContainer returns null when no entries — set 'ls' commands to empty.
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.deepEqual(r.networks, { checked: 0, removed: 0, skipped: 0 });
  assert.deepEqual(r.sandboxes, { checked: 0, removed: 0, skipped: 0 });
  assert.deepEqual(r.natsAccounts, { checked: 0, removed: 0, skipped: 0 });
  assert.deepEqual(r.jsData, { checked: 0, removed: 0, skipped: 0 });
});

test('T3 — orphan tenant network removed, live preserved', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: null }];
  mock.networks = [
    { Name: 'tenant-ws-live' },
    { Name: 'tenant-ws-orphan' },
    { Name: 'bridge' }, // non-tenant — ignored
  ];
  // execInNatsContainer returns null when no entries — set 'ls' commands to empty.
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.equal(r.networks.removed, 1);
  assert.deepEqual(mock.removedNetworks, ['tenant-ws-orphan']);
});

test('T3c — orphan network with a LEAKED endpoint: the orphan container is force-reaped so the network removes', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: null }];
  mock.networks = [{ Name: 'tenant-ws-orphan' }];
  // A failed/raced teardown left a container still attached to the orphan network, and its
  // sandbox_sessions row is already gone — so the sandbox sub-sweep (listContainers, here empty)
  // can NOT map it and skips it, and the network 409'd on "active endpoints" every cycle forever.
  // The network NAME attributes it: the network sweep must force-reap the orphan, then remove.
  mock.networkEndpoints.set('tenant-ws-orphan', ['cid-leak']);
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.ok(mock.removedContainers.includes('cid-leak'), 'orphan endpoint container force-reaped');
  assert.deepEqual(mock.removedNetworks, ['tenant-ws-orphan'], 'orphan network removed');
  assert.equal(r.networks.removed, 1);
});

test('T4 — orphan sandbox container removed; live preserved', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: null }];
  mock.containers = [
    { Id: 'cid-live', Names: ['/sandbox-live'], Labels: { 'agentworkspace.workspace-id': 'ws-live' } },
    { Id: 'cid-orphan', Names: ['/sandbox-orphan'], Labels: { 'agentworkspace.workspace-id': 'ws-gone' } },
    { Id: 'cid-unlabeled', Names: ['/sandbox-rogue'] }, // no label — ignored
  ];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.equal(r.sandboxes.removed, 1);
  assert.deepEqual(mock.removedContainers, ['cid-orphan']);
});

test('T4a — archived workspace sandbox is treated as orphan (INCIDENT-2026-05-29 Bug B)', async () => {
  reset();
  mock.pgRows = [
    { id: 'ws-active',   nats_account_public_key: null, is_archived: false },
    { id: 'ws-archived', nats_account_public_key: null, is_archived: true  },
  ];
  mock.containers = [
    { Id: 'cid-active',   Names: ['/sandbox-active'],   Labels: { 'agentworkspace.workspace-id': 'ws-active'   } },
    { Id: 'cid-archived', Names: ['/sandbox-archived'], Labels: { 'agentworkspace.workspace-id': 'ws-archived' } },
  ];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.equal(r.sandboxes.removed, 1);
  assert.deepEqual(mock.removedContainers, ['cid-archived']);
});

test('T4b — sandbox without workspace-id label resolved via DB JOIN through sandbox-id', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: null, is_archived: false }];
  mock.sandboxSessionRows = [
    { sandbox_id: 'sb-orphan', workspace_id: 'ws-gone' },
    { sandbox_id: 'sb-live',   workspace_id: 'ws-live' },
  ];
  mock.containers = [
    // legacy containers (pre-INCIDENT-2026-05-29) carry only the sandbox-id label
    { Id: 'cid-live',   Names: ['/sandbox-live'],   Labels: { 'agentworkspace.sandbox-id': 'sb-live'   } },
    { Id: 'cid-orphan', Names: ['/sandbox-orphan'], Labels: { 'agentworkspace.sandbox-id': 'sb-orphan' } },
    // unresolvable — no labels at all → MUST be skipped, not blindly removed
    { Id: 'cid-rogue',  Names: ['/sandbox-rogue']  },
  ];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.equal(r.sandboxes.removed, 1);
  assert.deepEqual(mock.removedContainers, ['cid-orphan']);
});

test('T5 — SYS account pubkey filtered out of $SYS.REQ.CLAIMS.DELETE', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: 'ACC_LIVE' }];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', [
    'ACC_LIVE.jwt',
    'ACC_ORPHAN.jwt',
    'SYS_PUBKEY.jwt', // appears orphan against PG but is our SYS — MUST be filtered
  ].join('\n'));
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const r = await build().sweepOnce();
  assert.equal(r.natsAccounts.checked, 3);
  assert.equal(r.natsAccounts.removed, 1, 'one account actually deleted (the non-SYS orphan)');
  assert.equal(mock.encodeDeletePayloads.length, 1);
  assert.deepEqual(mock.encodeDeletePayloads[0], ['ACC_ORPHAN'], 'SYS pubkey was filtered before encodeDeleteRequest');
  assert.equal(mock.natsRequests[0].subject, '$SYS.REQ.CLAIMS.DELETE');
});

test('T6 — JetStream sub-sweep removes orphan dir; SYS preserved', async () => {
  reset();
  mock.pgRows = [{ id: 'ws-live', nats_account_public_key: 'ACC_LIVE' }];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', '');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', [
    'ACC_LIVE',
    'ACC_ORPHAN',
    'SYS_PUBKEY', // appears orphan but is SYS — MUST be excluded
  ].join('\n'));
  mock.execResponses.set('sh -c rm -rf -- /data/jetstream/ACC_ORPHAN', '');
  const r = await build().sweepOnce();
  assert.equal(r.jsData.checked, 3);
  assert.equal(r.jsData.removed, 1);
  assert.ok(
    mock.execCalls.some((c) => c === 'sh -c rm -rf -- /data/jetstream/ACC_ORPHAN'),
    'rm -rf executed for the actual orphan',
  );
  assert.ok(
    !mock.execCalls.some((c) => c.includes('rm -rf -- /data/jetstream/SYS_PUBKEY')),
    'SYS dir was NOT rm-rf-d',
  );
});

test('T8 — retention: archived-beyond-grace reaped; archived-within-grace + active preserved', async () => {
  reset();
  // grace = 600s. ACC_ACTIVE: not archived → always protected. ACC_RECENT:
  // archived 100s ago (< grace) → still in the /unarchive window → protected.
  // ACC_OLD: archived 1000s ago (> grace) → now a reapable orphan.
  mock.pgRows = [
    { id: 'ws-active', nats_account_public_key: 'ACC_ACTIVE', is_archived: false, archived_age_secs: 0 },
    { id: 'ws-recent', nats_account_public_key: 'ACC_RECENT', is_archived: true,  archived_age_secs: 100 },
    { id: 'ws-old',    nats_account_public_key: 'ACC_OLD',    is_archived: true,  archived_age_secs: 1000 },
  ];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', ['ACC_ACTIVE.jwt', 'ACC_RECENT.jwt', 'ACC_OLD.jwt'].join('\n'));
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', ['ACC_ACTIVE', 'ACC_RECENT', 'ACC_OLD'].join('\n'));
  mock.execResponses.set('sh -c rm -rf -- /data/jetstream/ACC_OLD', '');
  const r = await build({ archiveRetentionMs: 600_000 }).sweepOnce();
  // NATS account sub-sweep: only the beyond-grace orphan is deleted.
  assert.equal(mock.encodeDeletePayloads.length, 1);
  assert.deepEqual(mock.encodeDeletePayloads[0], ['ACC_OLD'], 'only the beyond-grace archived account is reaped');
  assert.equal(r.natsAccounts.removed, 1);
  // JetStream sub-sweep: only ACC_OLD dir removed.
  assert.equal(r.jsData.removed, 1);
  assert.ok(mock.execCalls.some((c) => c === 'sh -c rm -rf -- /data/jetstream/ACC_OLD'), 'beyond-grace JS dir reaped');
  assert.ok(!mock.execCalls.some((c) => c.includes('ACC_RECENT')), 'within-grace archived account preserved (unarchive window)');
  assert.ok(!mock.execCalls.some((c) => c.includes('rm -rf -- /data/jetstream/ACC_ACTIVE')), 'active account preserved');
});

test('T9 — TOCTOU: a workspace created mid-sweep is re-validated as live and NOT reaped (INCIDENT-2026-06-02)', async () => {
  reset();
  // fetchLiveSets()'s snapshot is taken at sweep START — before seed.mjs
  // committed the workspace during full-reset.sh's boot sweep → empty protected set.
  mock.pgRows = [];
  // ...but by the time confirmOrphans() re-validates (after the slow network +
  // sandbox sub-sweeps + broker read), the row IS committed and protected.
  mock.pgRowsAtRevalidation = [
    { id: 'ws-new', nats_account_public_key: 'ACC_NEW', is_archived: false, archived_age_secs: 0 },
  ];
  // the broker already holds the freshly-pushed account JWT + its JetStream dir.
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', 'ACC_NEW.jwt');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', 'ACC_NEW');
  const r = await build().sweepOnce();
  // Pre-fix: ACC_NEW is absent from the empty initial snapshot → orphaned →
  // CLAIMS.DELETE'd → whole fleet can't auth (the dead-fleet bug). The fresh
  // re-validation drops it before any destructive call.
  assert.equal(mock.encodeDeletePayloads.length, 0, 'no $SYS.REQ.CLAIMS.DELETE for the freshly-created account');
  assert.equal(r.natsAccounts.removed, 0, 'NATS account re-validated as live → not reaped');
  assert.equal(r.jsData.removed, 0, 'JetStream dir re-validated as live → not reaped');
  assert.ok(!mock.execCalls.some((c) => c.includes('rm -rf -- /data/jetstream/ACC_NEW')), 'live account JS dir not rm-rf-d');
});

test('T10 — already-reaped account is NOT re-deleted on the next sweep (dev 2026-06-08 churn)', async () => {
  reset();
  // An archived-beyond-grace workspace: a genuine orphan the first sweep reaps.
  mock.pgRows = [
    { id: 'ws-old', nats_account_public_key: 'ACC_OLD', is_archived: true, archived_age_secs: 1000 },
  ];
  // The broker keeps listing ACC_OLD even AFTER the delete (full-resolver renames
  // the JWT to .jwt.deleted but holds the account in /accountz until restart) —
  // model that by returning the same pubkey on every sweep.
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', 'ACC_OLD.jwt');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const sweeper = build({ archiveRetentionMs: 600_000 });

  const first = await sweeper.sweepOnce();
  assert.equal(first.natsAccounts.removed, 1, 'first sweep reaps the genuine orphan');
  assert.deepEqual(mock.encodeDeletePayloads, [['ACC_OLD']], 'one CLAIMS.DELETE issued');

  // Second sweep: same broker state (ACC_OLD still in /accountz). The dedup guard
  // must NOT re-issue CLAIMS.DELETE — this is the churn the fix kills.
  const second = await sweeper.sweepOnce();
  assert.equal(second.natsAccounts.removed, 0, 'second sweep does not re-delete the already-reaped account');
  assert.equal(mock.encodeDeletePayloads.length, 1, 'still exactly one CLAIMS.DELETE across both sweeps');
});

test('T11 — reaped-set self-clears once the broker drops the account (post-restart)', async () => {
  reset();
  mock.pgRows = [
    { id: 'ws-old', nats_account_public_key: 'ACC_OLD', is_archived: true, archived_age_secs: 1000 },
  ];
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', 'ACC_OLD.jwt');
  mock.execResponses.set('sh -c ls /data/jetstream 2>/dev/null', '');
  const sweeper = build({ archiveRetentionMs: 600_000 });
  await sweeper.sweepOnce(); // reaps + remembers ACC_OLD
  assert.equal(mock.encodeDeletePayloads.length, 1);

  // Broker restarts → ACC_OLD is gone from /accountz (.jwt.deleted not listed).
  // The prune drops it from the reaped-set. If a DIFFERENT orphan now appears
  // with the SAME pubkey reused, it must be reapable again — prove the set is
  // pruned by re-presenting ACC_OLD as a fresh broker orphan after it vanished.
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', ''); // broker dropped it
  const cleared = await sweeper.sweepOnce();
  assert.equal(cleared.natsAccounts.checked, 0, 'no broker accounts this pass');
  // Now ACC_OLD reappears (pubkey reuse / re-mint that is itself an orphan).
  mock.execResponses.set('sh -c ls /data/jwt 2>/dev/null', 'ACC_OLD.jwt');
  const reappeared = await sweeper.sweepOnce();
  assert.equal(reappeared.natsAccounts.removed, 1, 'pruned set lets a genuinely-new orphan reusing the pubkey be reaped');
  assert.equal(mock.encodeDeletePayloads.length, 2, 'a second CLAIMS.DELETE after the broker dropped+reused the pubkey');
});

test('T7 — concurrent sweepOnce() short-circuits on inFlight', async () => {
  reset();
  mock.pgRows = [];
  let resolveBlock!: () => void;
  const stalled = new Promise<void>((r) => { resolveBlock = r; });
  override('withSuperuserClient', async (fn: (c: any) => Promise<unknown>) => {
    await stalled;
    return fn({ query: async () => ({ rows: [], rowCount: 0 }) });
  });
  const sweeper = build();
  const first = sweeper.sweepOnce();
  const second = await sweeper.sweepOnce();
  assert.deepEqual(second.networks, { checked: 0, removed: 0, skipped: 0 });
  assert.deepEqual(second.sandboxes, { checked: 0, removed: 0, skipped: 0 });
  resolveBlock();
  await first;
  // Restore default stub for any subsequent re-runs.
  override('withSuperuserClient', async (fn: (c: any) => Promise<unknown>) => {
    if (mock.superuserUnset) return null;
    return fn({ query: async () => ({ rows: mock.pgRows, rowCount: mock.pgRows.length }) });
  });
});
