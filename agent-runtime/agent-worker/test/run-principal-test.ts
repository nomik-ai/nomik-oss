#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING §9.2 — resolveTurnWakerAssertion: the run-snapshot + mixed-principal
// fail-closed rule. These are the worker-side invariants that keep "fetch MY email" from ever
// silently reading the WRONG person's mailbox when a turn coalesces several inbox messages.
//
// Run: tsx --test test/run-principal-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTurnWakerAssertion, resolveTurnActingPrincipal } from '../../shared/runPrincipal';

const ALICE = 'aaaaaaaa-0000-0000-0000-000000000001';
const BOB = 'bbbbbbbb-0000-0000-0000-000000000002';

test('empty batch ⇒ no assertion (personal bindings unreachable)', () => {
  assert.equal(resolveTurnWakerAssertion([]), undefined);
});

test('a batch with no actingPrincipalId (cron / system) ⇒ no assertion', () => {
  assert.equal(resolveTurnWakerAssertion([{}, {}]), undefined);
});

test('single human waker with a signed assertion ⇒ that assertion', () => {
  assert.equal(
    resolveTurnWakerAssertion([{ actingPrincipalId: ALICE, wakerAssertion: 'sig-alice-1' }]),
    'sig-alice-1',
  );
});

test('actingPrincipalId present but NO assertion ⇒ none (advisory id never grants access)', () => {
  assert.equal(resolveTurnWakerAssertion([{ actingPrincipalId: ALICE }]), undefined);
});

test('🔴 MIXED principals in one coalesced turn ⇒ none, even when both carry a valid assertion', () => {
  // The agent must NEVER silently pick one of two people — fail closed, ask which.
  assert.equal(
    resolveTurnWakerAssertion([
      { actingPrincipalId: ALICE, wakerAssertion: 'sig-alice' },
      { actingPrincipalId: BOB, wakerAssertion: 'sig-bob' },
    ]),
    undefined,
  );
});

test('same principal across messages ⇒ the MOST RECENT assertion (least likely expired)', () => {
  assert.equal(
    resolveTurnWakerAssertion([
      { actingPrincipalId: ALICE, wakerAssertion: 'sig-old' },
      { actingPrincipalId: ALICE, wakerAssertion: 'sig-new' },
    ]),
    'sig-new',
  );
});

test('same principal, only an earlier message carried the assertion ⇒ still found', () => {
  assert.equal(
    resolveTurnWakerAssertion([
      { actingPrincipalId: ALICE, wakerAssertion: 'sig-1' },
      { actingPrincipalId: ALICE }, // a later follow-up without one
    ]),
    'sig-1',
  );
});

// ── resolveTurnActingPrincipal (the in-chat provenance chip's advisory display id) ──
// Same single-distinct rule as the assertion, so the chip can NEVER name a principal the agent
// isn't actually authorized to act as.

test('acting-principal: single human across the batch ⇒ that principal (the chip name)', () => {
  assert.equal(
    resolveTurnActingPrincipal([{ actingPrincipalId: ALICE, wakerAssertion: 'sig' }, { actingPrincipalId: ALICE }]),
    ALICE,
  );
});

test('acting-principal: even WITHOUT an assertion, a single advisory id resolves (chip ≠ authz)', () => {
  // The chip is a display label; it shows "acting as Alice" even when no signed assertion exists
  // (the connector call still fails closed — the assertion, not this, gates access).
  assert.equal(resolveTurnActingPrincipal([{ actingPrincipalId: ALICE }]), ALICE);
});

test('acting-principal: 🔴 MIXED principals ⇒ undefined (chip shows nothing, never the wrong name)', () => {
  assert.equal(
    resolveTurnActingPrincipal([{ actingPrincipalId: ALICE }, { actingPrincipalId: BOB }]),
    undefined,
  );
});

test('acting-principal: autonomous (no acting id) ⇒ undefined', () => {
  assert.equal(resolveTurnActingPrincipal([{}, {}]), undefined);
});
