#!/usr/bin/env -S npx tsx --test
// workspaces-api billing double-billing guard (DEEP-AUDIT-2026-06-15 §1.3). Stripe Checkout in
// mode:'subscription' ALWAYS opens a NEW subscription, so an in-app "upgrade" for a workspace that
// already has a live subscription would bill the customer twice (no proration anywhere). This locks
// the rule that decides when a plan change must go through the Customer Portal (in-place + prorated)
// instead of a fresh checkout. Pure, no Stripe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeSubscriptionMustUsePortal } from '../src/presentation/controllers/CheckoutController';

test('no subscription / free workspace → checkout is fine (no double-billing risk)', () => {
  assert.equal(activeSubscriptionMustUsePortal(null), false);
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: null, status: 'active' }), false);
});

test('a LIVE Stripe subscription must change plan via the portal (Checkout would double it)', () => {
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: 'sub_1', status: 'active' }), true);
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: 'sub_1', status: 'trialing' }), true);
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: 'sub_1', status: 'past_due' }), true);
});

test('a dead subscription (canceled/incomplete) → a fresh checkout is the correct re-subscribe', () => {
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: 'sub_1', status: 'canceled' }), false);
  assert.equal(activeSubscriptionMustUsePortal({ stripeSubscriptionId: 'sub_1', status: 'incomplete' }), false);
});
