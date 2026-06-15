#!/usr/bin/env tsx
// BROWSER-CONTROL — the gate policy decision logic (pure, no infra).
// Usage: tsx --test test/browser-gate-policy-test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserGatePolicy } from '../src/domain/services/browserGatePolicy';

test('navigate is allowed in any mode (low-risk, egress-bounded)', () => {
  assert.equal(browserGatePolicy('navigate', 'unattended').decision, 'approve');
  assert.equal(browserGatePolicy('navigate', 'attended').decision, 'approve');
});

test('consequential actions (read/click/type/capture) are DENIED unattended (fail-closed)', () => {
  assert.equal(browserGatePolicy('click', 'unattended').decision, 'deny');
  assert.equal(browserGatePolicy('type', 'unattended').decision, 'deny');
  // capture (T1.1) persists a secret → at least as strict as a write.
  assert.equal(browserGatePolicy('capture', 'unattended').decision, 'deny');
  // read is gated ONLY on the device path (the broker mints it there) — reading the user's own
  // authenticated DOM unattended would be silent exfiltration, so it fails closed.
  assert.equal(browserGatePolicy('read', 'unattended').decision, 'deny');
});

test('consequential actions are allowed ONLY in an attended session', () => {
  assert.equal(browserGatePolicy('click', 'attended').decision, 'approve');
  assert.equal(browserGatePolicy('type', 'attended').decision, 'approve');
  assert.equal(browserGatePolicy('capture', 'attended').decision, 'approve');
  assert.equal(browserGatePolicy('read', 'attended').decision, 'approve');
});

test('an unknown / dangerous action kind fails closed', () => {
  assert.equal(browserGatePolicy('Runtime.evaluate', 'attended').decision, 'deny');
  assert.equal(browserGatePolicy('', 'attended').decision, 'deny');
});
