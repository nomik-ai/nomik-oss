#!/usr/bin/env tsx
// next-UX P6 (P6-A) — the suite MODULE entitlements seeded onto the plan catalog (mig 219). Proves the
// ENTITLEMENT axis is real end-to-end: each tier's features carry the right module keys AND the resolver
// unlocks the right modules for that tier. billing.plan is the public catalog (no RLS), read directly.
//
// Env: SUPERUSER_DATABASE_URL. Run: pnpm --filter @agentworkspace/workspaces-api run test:plan-modules

const DB = process.env.SUPERUSER_DATABASE_URL || 'postgresql://agentworkspace:postgres@localhost:15432/agentworkspace_auth';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resolveModuleState, MODULE_REGISTRY } from '../src/modules/suite/registry';

const db = new pg.Client({ connectionString: DB });
before(async () => { await db.connect(); });
after(async () => { await db.end(); });

// Entitlement coverage is asserted for RAMPED (purchasable) modules only: a coming-soon module
// resolves to 'soon' before the resolver ever checks entitlement, so it carries no plan key until
// it ramps. This still guards the real invariant — the moment a module ramps it must be plan-covered.
const RAMPED_MODULES = MODULE_REGISTRY.filter((m) => m.ramped);

async function features(planId: string): Promise<Record<string, unknown>> {
  const r = await db.query(`SELECT entitlements->'features' AS f FROM billing.plan WHERE id = $1`, [planId]);
  assert.ok(r.rows[0], `plan ${planId} exists`);
  return r.rows[0].f as Record<string, unknown>;
}

test('free entitles NO suite modules', async () => {
  const f = await features('free');
  for (const m of RAMPED_MODULES) assert.equal(f[m.entitlementKey], false, `${m.id} must be false on free`);
});

test('pro entitles crm only (the entry SMB module)', async () => {
  const f = await features('pro');
  assert.equal(f.crm, true);
  assert.equal(f.finance, false);
  assert.equal(f.support, false);
  assert.equal(f.analytics, false);
});

test('enterprise entitles the full suite', async () => {
  const f = await features('enterprise');
  for (const m of RAMPED_MODULES) assert.equal(f[m.entitlementKey], true, `${m.id} must be true on enterprise`);
});

test('business (mig 223) entitles the full suite + audit, but NOT sso/onPrem (the SMB tier below enterprise)', async () => {
  const f = await features('business'); // also asserts the business plan row exists
  for (const m of RAMPED_MODULES) assert.equal(f[m.entitlementKey], true, `${m.id} must be true on business`);
  assert.equal(f.audit, true, 'business includes audit');
  assert.equal(f.sso, false, 'sso stays enterprise-only');
  assert.equal(f.onPrem, false, 'onPrem stays enterprise-only');
});

test('platform features (sso/audit/onPrem) survive the module merge', async () => {
  const ent = await features('enterprise');
  assert.equal(ent.sso, true);
  assert.equal(ent.audit, true);
  assert.equal(ent.onPrem, true);
});

test('the resolver gates a ramped module by the tier features (free → locked, enterprise → on)', async () => {
  const free = await features('free');
  const ent = await features('enterprise');
  // finance is ramped:false in the registry; force ramped to isolate the ENTITLEMENT axis.
  const finance = { ...MODULE_REGISTRY.find((m) => m.id === 'finance')!, ramped: true };
  assert.equal(resolveModuleState(finance, free, 'cloud'), 'locked', 'free (no finance) → locked');
  assert.equal(resolveModuleState(finance, ent, 'cloud'), 'on', 'enterprise (finance entitled) → on');
});
