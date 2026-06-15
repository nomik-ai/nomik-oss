#!/usr/bin/env node
// WS-ISO PR6 — quotas helper contract.
//
// Pure-logic checks of `getEffectiveQuota`. The `requireQuota` middleware is
// HTTP-shaped and best covered by the per-service integration tests; this file
// pins the resolution rule + the TIERS map so a regression in either is caught
// at platform-build time, not at runtime in a CI lane.

import { TIERS, getEffectiveQuota } from '../dist/quotas/index.js';

let failures = 0;
const ok = (cond, msg) => { console.log(`${cond ? '✅' : '❌'} ${msg}`); if (!cond) failures++; };

// ── TIERS shape ──────────────────────────────────────────────────────────
// 2026-06 QA bump (see the TIERS comment in src/quotas/index.ts): free/pro ceilings are
// deliberately QA-loosened and REVISIT-before-launch, so exact values are NOT pinned here.
// The durable contract is structural: every free/pro/business dimension stays a FINITE positive
// number — `undefined` (unlimited) is reserved for enterprise, and a -1/NaN would reject
// every request under getEffectiveQuota's fail-closed semantics.
for (const tier of ['free', 'pro', 'business']) {
  for (const [dim, v] of Object.entries(TIERS[tier])) {
    ok(Number.isFinite(v) && v > 0, `${tier}.${dim} is a finite positive ceiling (got ${v})`);
  }
}
ok(TIERS.enterprise.max_agents === undefined, 'enterprise tier has NO baked max_agents (negotiated per-deal)');
ok(getEffectiveQuota('business', undefined, 'max_agents') === TIERS.business.max_agents, 'business tier resolves its baked ceiling');

// ── Resolution: overrides > tier > undefined ─────────────────────────────
ok(getEffectiveQuota('free', null, 'max_agents') === TIERS.free.max_agents, 'no overrides → free baseline');
ok(getEffectiveQuota('free', {}, 'max_agents') === TIERS.free.max_agents, 'empty overrides → free baseline');
ok(getEffectiveQuota('free', { max_agents: 10 }, 'max_agents') === 10, 'overrides[dim] WINS over tier baseline');
ok(getEffectiveQuota('free', { max_agents: 0 }, 'max_agents') === 0, 'override 0 is honored (NOT treated as unset)');
ok(getEffectiveQuota('enterprise', null, 'max_agents') === undefined, 'enterprise with no override → undefined (unlimited)');
ok(
  getEffectiveQuota('enterprise', { max_agents: 100 }, 'max_agents') === 100,
  'enterprise WITH override returns the override (negotiated ceiling)',
);
ok(getEffectiveQuota('pro', null, 'max_storage_mb') === TIERS.pro.max_storage_mb, 'pro storage baseline');
ok(
  getEffectiveQuota('pro', { max_storage_mb: 500 }, 'max_storage_mb') === 500,
  'override can LOWER the ceiling (e.g. probationary downgrade)',
);

// ── Unknown dimension defaults to undefined (unlimited) ──────────────────
// @ts-expect-error — runtime-only check for unknown key behavior.
ok(getEffectiveQuota('free', null, 'made_up_dim') === undefined, 'unknown dimension → undefined');

console.log(`\n${failures === 0 ? '🎉 Quotas contract VERIFIED' : `⚠️  ${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
