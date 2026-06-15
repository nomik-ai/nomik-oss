#!/usr/bin/env -S npx tsx --test
// runtime-api D45 context-prefs injection (DEEP-AUDIT-2026-06-15 §2.2). The agent worker already
// consumes OPERATOR_CONTEXT_PREFS_JSON, but runtime-api never populated it, so every operator's
// detail_level / altitude / quiet_hours / autonomy_dial / nudges were silently ignored. This locks
// the pure env-decision: a member who never set prefs (null / {} / non-object) yields NO env var so
// the prompt stays byte-identical; real prefs serialize through. Pure, no DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contextPrefsToEnvJson } from '../src/infrastructure/contextPrefs/OperatorContextPrefsReader';

test('no meaningful prefs → undefined (no env var → byte-identical prompt)', () => {
  assert.equal(contextPrefsToEnvJson(null), undefined);
  assert.equal(contextPrefsToEnvJson(undefined), undefined);
  assert.equal(contextPrefsToEnvJson({}), undefined);
  assert.equal(contextPrefsToEnvJson('high'), undefined);   // non-object
  assert.equal(contextPrefsToEnvJson(['high']), undefined); // arrays are not prefs objects
});

test('real prefs serialize to JSON for the env var', () => {
  const prefs = { detail_level: 'high', altitude: 'org', nudges_opt_in: false };
  const json = contextPrefsToEnvJson(prefs);
  assert.equal(typeof json, 'string');
  assert.deepEqual(JSON.parse(json as string), prefs);
});

test('a single-field pref still counts (the gate is "any key", not "all fields")', () => {
  assert.equal(contextPrefsToEnvJson({ autonomy_dial: 'tuned' }), '{"autonomy_dial":"tuned"}');
});
