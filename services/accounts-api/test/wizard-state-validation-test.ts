#!/usr/bin/env -S npx tsx --test
// accounts-api wizard-state validation (DEEP-AUDIT-2026-06-15 §2.1). The onboarding + context-genesis
// wizards now persist to /v1/me/wizard-state/:scope instead of localStorage only. This locks the pure
// scope + payload validators so a regression can't (a) accept an unbounded/non-object state, or
// (b) accept an out-of-charset scope that would bloat the per-user jsonb map. No DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidWizardScope, validateWizardStatePayload } from '../src/presentation/controllers/MeContextController';

test('scope: the real scopes pass, junk is rejected', () => {
  assert.equal(isValidWizardScope('onboarding'), true);
  assert.equal(isValidWizardScope('context-genesis:402635a0-0000-0000-0000-000000000001'), true);
  assert.equal(isValidWizardScope(''), false);              // empty
  assert.equal(isValidWizardScope('a'.repeat(81)), false);  // too long
  assert.equal(isValidWizardScope('onboarding/../etc'), false); // out-of-charset (slash, dot)
  assert.equal(isValidWizardScope('drop table'), false);    // space
});

test('payload: a plain object passes', () => {
  assert.equal(validateWizardStatePayload({ step: 2, answers: { q3: 'protect evenings' } }), null);
  assert.equal(validateWizardStatePayload({}), null);
});

test('payload: non-objects are rejected (not silently coerced)', () => {
  assert.match(validateWizardStatePayload(null) ?? '', /JSON object/);
  assert.match(validateWizardStatePayload(undefined) ?? '', /JSON object/);
  assert.match(validateWizardStatePayload('hi') ?? '', /JSON object/);
  assert.match(validateWizardStatePayload([1, 2, 3]) ?? '', /JSON object/);
  assert.match(validateWizardStatePayload(42) ?? '', /JSON object/);
});

test('payload: an oversized state is rejected (no megabyte stashing per scope)', () => {
  const huge = { blob: 'x'.repeat(70 * 1024) };
  assert.match(validateWizardStatePayload(huge) ?? '', /exceeds/);
});
