#!/usr/bin/env tsx
// Layer A — truncation policy (D-HEAL-4). Pure decision function; no API calls. Locks the bounded
// escalate→synthesize and continue→accept ladders so a truncated turn can't spiral cost or 400.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideTruncation,
  freshTruncationState,
  DEFAULT_MAX_OUTPUT,
  MAX_OUTPUT_CAP,
  MAX_TOKEN_ESCALATIONS,
} from '../src/resilience/truncation';

test('default output cap is the raised 16384 (D-HEAL-4)', () => {
  assert.equal(DEFAULT_MAX_OUTPUT, 16384);
  assert.equal(freshTruncationState().maxOutput, 16384);
});

test('truncated tool-call → escalate ×2 (capped), then synthesize_and_continue', () => {
  const s = freshTruncationState();
  const d1 = decideTruncation(true, s);
  assert.equal(d1.action, 'escalate');
  assert.equal(d1.maxOutput, 32768); // 16384 → 32768
  assert.equal(s.maxOutput, 32768);

  const d2 = decideTruncation(true, s);
  assert.equal(d2.action, 'escalate');
  assert.equal(d2.maxOutput, MAX_OUTPUT_CAP); // capped at 32768

  const d3 = decideTruncation(true, s); // escalations exhausted
  assert.equal(d3.action, 'synthesize_and_continue');
  assert.equal(s.escalations, MAX_TOKEN_ESCALATIONS);
});

test('truncated prose → one continue_text, then accept', () => {
  const s = freshTruncationState();
  assert.equal(decideTruncation(false, s).action, 'continue_text');
  assert.equal(decideTruncation(false, s).action, 'accept'); // continuation budget exhausted
  assert.equal(s.continuations, 1);
});

test('escalation never exceeds the hard cap', () => {
  const s = freshTruncationState();
  decideTruncation(true, s);
  decideTruncation(true, s);
  assert.ok(s.maxOutput <= MAX_OUTPUT_CAP);
});
