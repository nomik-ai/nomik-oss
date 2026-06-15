#!/usr/bin/env tsx
// next-UX P6 — the SUITE feature resolver (SMB-SUITE-SPEC §5). PURE: no PG, no clock. Locks the
// 4-state matrix (FLAG ∧ ENTITLEMENT ∧ EDITION → on/locked/soon/stripped) + the OSS strip + the seed
// catalog. Run: pnpm --filter @agentworkspace/workspaces-api run test:suite-resolver

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveModuleState, resolveAvailableModules, cheapestUnlockingPlan, MODULE_REGISTRY, type ModuleDescriptor } from '../src/modules/suite/registry';

const mod = (over: Partial<ModuleDescriptor> = {}): ModuleDescriptor => ({
  id: 'x', name: 'X', description: '', entitlementKey: 'x', ramped: true, cloudOnly: true, ...over,
});

test('ON — ramped + entitled + cloud (all three true)', () => {
  assert.equal(resolveModuleState(mod(), { x: true }, 'cloud'), 'on');
});

test('LOCKED — ramped + cloud but NOT entitled → upsell (missing key = not entitled)', () => {
  assert.equal(resolveModuleState(mod(), { x: false }, 'cloud'), 'locked');
  assert.equal(resolveModuleState(mod(), {}, 'cloud'), 'locked');
});

test('ON (free) — a ramped FREE module is ON without any entitlement key', () => {
  assert.equal(resolveModuleState(mod({ free: true }), {}, 'cloud'), 'on');
});

test('COMING-SOON — flag off (ramped:false), even when entitled', () => {
  assert.equal(resolveModuleState(mod({ ramped: false }), { x: true }, 'cloud'), 'soon');
});

test('FLAG override — a per-workspace flag opts a coming-soon module IN (then entitlement decides)', () => {
  const dark = mod({ id: 'finance', ramped: false, free: false, entitlementKey: 'finance' });
  assert.equal(resolveModuleState(dark, {}, 'cloud', { finance: true }), 'locked', 'opted-in but not entitled → locked');
  assert.equal(resolveModuleState(dark, { finance: true }, 'cloud', { finance: true }), 'on', 'opted-in + entitled → on');
});

test('FLAG override — flagging a ramped module OFF for a workspace is a kill switch → soon', () => {
  const live = mod({ id: 'analytics', ramped: true, free: false, entitlementKey: 'analytics' });
  assert.equal(resolveModuleState(live, { analytics: true }, 'cloud'), 'on', 'no flag → ramped default');
  assert.equal(resolveModuleState(live, { analytics: true }, 'cloud', { analytics: false }), 'soon', 'flagged off → killed');
});

test('FLAG fail-closed — undefined flags fall back to the static ramped default', () => {
  assert.equal(resolveModuleState(mod({ ramped: true, free: true }), {}, 'cloud', undefined), 'on');
  assert.equal(resolveModuleState(mod({ ramped: false }), {}, 'cloud', {}), 'soon');
});

test('OSS-STRIPPED — a cloud-only module on an OSS build, even when entitled + ramped', () => {
  assert.equal(resolveModuleState(mod(), { x: true }, 'oss'), 'stripped');
});

test('a non-cloud-only module is NOT stripped on OSS (falls through to its flag/entitlement)', () => {
  assert.equal(resolveModuleState(mod({ cloudOnly: false, ramped: false }), {}, 'oss'), 'soon');
});

test('resolveAvailableModules omits stripped modules entirely (the slot is absent on OSS)', () => {
  // every seed module is cloudOnly → an OSS build sees an EMPTY suite (no dead CTAs).
  assert.equal(resolveAvailableModules({}, 'oss').length, 0);
  // CRM (ramped+free) → ON; Analytics/Finance/Support (ramped+gated, no entitlement) → LOCKED.
  const cloud = resolveAvailableModules({}, 'cloud');
  assert.equal(cloud.length, MODULE_REGISTRY.length);
  assert.equal(cloud.find((m) => m.id === 'crm')?.state, 'on');
  assert.equal(cloud.find((m) => m.id === 'crm')?.route, 'crm');
  assert.ok(['analytics', 'finance', 'support'].every((id) => cloud.find((m) => m.id === id)?.state === 'locked'));
  // With the analytics entitlement (pro/enterprise), Analytics flips ON + opens its route.
  const ent = resolveAvailableModules({ analytics: true }, 'cloud');
  assert.equal(ent.find((m) => m.id === 'analytics')?.state, 'on');
  assert.equal(ent.find((m) => m.id === 'analytics')?.route, 'analytics');
});

test('cheapestUnlockingPlan — the lowest TIER carrying the entitlement (ignores Enterprise=0 pricing)', () => {
  // A synthetic 3-tier catalog (no business) — analytics rides only enterprise HERE, so that's the answer.
  // This isolates the cheapest-by-rank logic; the LIVE catalog includes business, and the next test proves
  // analytics → business there (don't read this enterprise answer as the production upsell).
  const plans = [
    { id: 'free', name: 'Free', amountCents: 0, entitlements: { features: { crm: false, analytics: false } } },
    { id: 'pro', name: 'Pro', amountCents: 4900, entitlements: { features: { crm: true, analytics: false } } },
    { id: 'enterprise', name: 'Enterprise', amountCents: 0, entitlements: { features: { crm: true, analytics: true } } },
  ];
  assert.deepEqual(cheapestUnlockingPlan(plans, 'crm'), { planId: 'pro', planName: 'Pro', priceCents: 4900 });
  assert.deepEqual(cheapestUnlockingPlan(plans, 'analytics'), { planId: 'enterprise', planName: 'Enterprise', priceCents: 0 });
  assert.equal(cheapestUnlockingPlan(plans, 'nonexistent'), null, 'no plan carries it → null');
});

test('cheapestUnlockingPlan — business ranks BELOW enterprise (the upsell points at the cheaper full-suite tier)', () => {
  const plans = [
    { id: 'free', name: 'Free', amountCents: 0, entitlements: { features: {} } },
    { id: 'pro', name: 'Pro', amountCents: 4900, entitlements: { features: { crm: true } } },
    { id: 'business', name: 'Business', amountCents: 19900, entitlements: { features: { crm: true, finance: true, support: true, analytics: true } } },
    { id: 'enterprise', name: 'Enterprise', amountCents: 0, entitlements: { features: { crm: true, finance: true, support: true, analytics: true, sso: true } } },
  ];
  // analytics rides business + enterprise → cheapest is BUSINESS (rank 2 < enterprise 3), NOT the costlier enterprise.
  assert.deepEqual(cheapestUnlockingPlan(plans, 'analytics'), { planId: 'business', planName: 'Business', priceCents: 19900 });
  assert.deepEqual(cheapestUnlockingPlan(plans, 'finance'), { planId: 'business', planName: 'Business', priceCents: 19900 });
  // crm still resolves to the cheapest tier that carries it — pro.
  assert.deepEqual(cheapestUnlockingPlan(plans, 'crm'), { planId: 'pro', planName: 'Pro', priceCents: 4900 });
});

test('the seed catalog — CRM is the free module; Analytics/Finance/Support ramped + entitlement-gated + routed', () => {
  assert.deepEqual(MODULE_REGISTRY.map((m) => m.id), ['crm', 'finance', 'support', 'analytics', 'marketing', 'hr']);
  const crm = MODULE_REGISTRY.find((m) => m.id === 'crm')!;
  assert.ok(crm.ramped && crm.free && crm.route === 'crm', 'CRM ramped + free + routed');
  // Analytics/Finance/Support: ramped + gated (not free) + routed to their own surface (their surfaces landed).
  assert.ok(['analytics', 'finance', 'support'].every((id) => {
    const m = MODULE_REGISTRY.find((x) => x.id === id)!;
    return m.cloudOnly && m.ramped && !m.free && m.route === id && m.entitlementKey === id;
  }), 'Analytics/Finance/Support ramped + gated + routed');
  // Marketing/HR: COMING SOON (next-UX f50 breadth) — cloud-only, not yet ramped, no route until their surfaces land.
  assert.ok(['marketing', 'hr'].every((id) => {
    const m = MODULE_REGISTRY.find((x) => x.id === id)!;
    return m.cloudOnly && !m.ramped && !m.route;
  }), 'Marketing/HR coming-soon (unramped, routeless)');
});
