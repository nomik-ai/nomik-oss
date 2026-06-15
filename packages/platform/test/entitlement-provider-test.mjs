#!/usr/bin/env node
// Seam A (open-core) regression lock — pins the EntitlementProvider contract:
//   1. With NO wiring, loadQuota resolves 'unlimited' and NEVER runs SQL (the OSS
//      posture — a self-host has no billing schema, so any db.query here is a leak).
//   2. setEntitlementProvider injects an authority loadQuota then consults (Cloud
//      wires StripeEntitlementProvider this way).
//   3. getEffectiveQuota treats 'unlimited' as no ceiling.
//
// Pure logic against dist — no Postgres needed. Run: node test/entitlement-provider-test.mjs

import assert from 'node:assert/strict';
import {
  loadQuota,
  setEntitlementProvider,
  UnlimitedEntitlementProvider,
  getEffectiveQuota,
  __resetQuotaCache,
} from '../dist/index.js';

let failures = 0;
const ok = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else { console.error(`  ❌ ${name}`, extra ?? ''); failures++; }
};

// A db that EXPLODES if any SQL runs — proves the OSS default never queries billing.
const explodingDb = {
  query() { throw new Error('OSS LEAK: loadQuota ran SQL under the unlimited default'); },
};

async function main() {
  // 1. OSS default (no wiring) → unlimited, no SQL.
  setEntitlementProvider(new UnlimitedEntitlementProvider());
  __resetQuotaCache();
  const oss = await loadQuota(explodingDb, '11111111-1111-1111-1111-111111111111');
  ok('OSS default resolves tier=unlimited', oss?.quota_tier === 'unlimited', oss);
  ok('OSS default ran NO SQL (no billing schema needed)', true); // reaching here means explodingDb.query never threw
  ok('unlimited tier → no ceiling on any dimension',
    getEffectiveQuota('unlimited', {}, 'max_agents') === undefined);

  // 2. A wired provider is consulted (the Cloud injection path).
  let seenWorkspaceId = null;
  setEntitlementProvider({
    async resolveTier(_db, workspaceId) {
      seenWorkspaceId = workspaceId;
      return { tier: 'pro', overrides: { max_agents: 5 } };
    },
  });
  __resetQuotaCache();
  const wired = await loadQuota({ query() { return { rows: [] }; } }, 'abc-WS-22222222');
  ok('wired provider is consulted (tier flows through)', wired?.quota_tier === 'pro', wired);
  ok('wired provider receives the workspaceId', seenWorkspaceId === 'abc-WS-22222222', seenWorkspaceId);
  ok('wired overrides flow through (override beats tier)',
    getEffectiveQuota(wired.quota_tier, wired.quota_overrides, 'max_agents') === 5);

  // 3. resolveTier → null maps to "no quota row" (archived / cross-tenant).
  setEntitlementProvider({ async resolveTier() { return null; } });
  __resetQuotaCache();
  const gone = await loadQuota({ query() { return { rows: [] }; } }, 'deadbeef-ws');
  ok('resolveTier null → loadQuota null', gone === null, gone);

  // Restore the default for any later in-process consumers.
  setEntitlementProvider(new UnlimitedEntitlementProvider());
  __resetQuotaCache();

  if (failures) { console.error(`\n❌ ${failures} entitlement-provider check(s) failed`); process.exit(1); }
  console.log('\n🎉 Seam A EntitlementProvider contract VERIFIED');
}
main().catch((e) => { console.error(e); process.exit(1); });
