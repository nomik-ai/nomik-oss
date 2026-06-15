#!/usr/bin/env tsx
// next-UX P6/P5 (org-as-billing-parent) — pure plan-math for MAX(workspace, org) inheritance. No DB.
// Run: pnpm --filter @agentworkspace/workspaces-api run test:entitlement-math

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maxEntitlements, higherPlan } from '../src/application/services/entitlementMath';
import type { PlanEntitlements } from '../src/domain/repositories/BillingRepository';

const free: PlanEntitlements = { maxAgents: 3, maxWorkspaces: 1, maxSeats: 3, includedUsageUsd: null, features: { sso: false, audit: false, onPrem: false } };
const business: PlanEntitlements = { maxAgents: 100, maxWorkspaces: 25, maxSeats: 50, includedUsageUsd: null, features: { sso: false, audit: true, onPrem: false, crm: true, finance: true, support: true, analytics: true } };
const enterprise: PlanEntitlements = { maxAgents: null, maxWorkspaces: null, maxSeats: null, includedUsageUsd: null, features: { sso: true, audit: true, onPrem: true, crm: true, finance: true, support: true, analytics: true } };

test('maxEntitlements: a feature is granted if EITHER plan grants it; a limit takes the higher', () => {
  const m = maxEntitlements(free, business);
  assert.equal(m.features.crm, true, 'free ⊔ business → crm');
  assert.equal(m.features.analytics, true);
  assert.equal(m.features.sso, false, 'neither grants sso');
  assert.equal(m.maxAgents, 100, 'higher agent ceiling');
  assert.equal(m.maxSeats, 50);
});

test('maxEntitlements: null (unlimited) wins the limit MAX; enterprise features lift business', () => {
  const m = maxEntitlements(business, enterprise);
  assert.equal(m.maxAgents, null, 'enterprise unlimited wins');
  assert.equal(m.maxWorkspaces, null);
  assert.equal(m.features.sso, true, 'enterprise sso lifts business');
  assert.equal(m.features.onPrem, true);
});

test('maxEntitlements is commutative + idempotent', () => {
  assert.deepEqual(maxEntitlements(free, business), maxEntitlements(business, free), 'commutative');
  assert.deepEqual(maxEntitlements(business, business), maxEntitlements(business, free), 'idempotent vs the lower floor');
});

test('higherPlan: free < pro < business < enterprise', () => {
  assert.equal(higherPlan('free', 'business'), 'business');
  assert.equal(higherPlan('enterprise', 'business'), 'enterprise');
  assert.equal(higherPlan('pro', 'business'), 'business');
  assert.equal(higherPlan('pro', 'pro'), 'pro');
});
