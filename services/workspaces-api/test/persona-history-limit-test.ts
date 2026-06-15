// next-UX P4 gap 3.2 — persona-history page-size cap. The GET …/persona/history read clamps its
// `?limit` so a long-lived agent's append-only change log can never return an unbounded result set.
// This locks the pure clamp `clampPersonaHistoryLimit` the route calls (agentRuntimeRoutes.ts).
// No DB, no HTTP — the cap is the whole risk surface.
// Run: tsx --test test/persona-history-limit-test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clampPersonaHistoryLimit } from '../src/presentation/routes/agentRuntimeRoutes.ts';

test('missing / non-numeric → default 50', () => {
  assert.equal(clampPersonaHistoryLimit(undefined), 50);
  assert.equal(clampPersonaHistoryLimit(''), 50); // Number('') is 0, not NaN — but '' should default
  assert.equal(clampPersonaHistoryLimit('abc'), 50);
  assert.equal(clampPersonaHistoryLimit(null), 50);
  assert.equal(clampPersonaHistoryLimit(['a']), 50); // a string[] query param
});

test('in-range value passes through (truncated to int)', () => {
  assert.equal(clampPersonaHistoryLimit('30'), 30);
  assert.equal(clampPersonaHistoryLimit(30), 30);
  assert.equal(clampPersonaHistoryLimit('30.9'), 30);
});

test('above the cap → 200 (the unbounded-log guard)', () => {
  assert.equal(clampPersonaHistoryLimit('250'), 200);
  assert.equal(clampPersonaHistoryLimit('100000'), 200);
  assert.equal(clampPersonaHistoryLimit('200'), 200);
});

test('below the floor → 1 (zero / negative never disables the LIMIT)', () => {
  assert.equal(clampPersonaHistoryLimit('0'), 1);
  assert.equal(clampPersonaHistoryLimit('-5'), 1);
  assert.equal(clampPersonaHistoryLimit('1'), 1);
});
