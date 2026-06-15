#!/usr/bin/env tsx
// Headless unit tests for the workflow expression evaluator (JSONata) — no
// broker / PG. Pins two things the prior regex-munging implementation got wrong:
//   1. unprefixed context access (`inputs.x`, `steps.y.output`) resolves, AND
//   2. the binding words (inputs|steps|run|ws|now) are NOT rewritten when they
//      appear inside STRING LITERALS or as property names — the old
//      `…replace(/…(inputs|steps|run|ws|now)…/, '$…')` corrupted prose like
//      "the run is now done" → "the $run is $now done".
//
// Run: pnpm exec tsx --test test/workflows-expression-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, evaluateBool, interpolate, type ExpressionContext } from '../src/modules/workflows/domain/expression';

function ctx(over: Partial<ExpressionContext> = {}): ExpressionContext {
  return {
    inputs: { x: 3, y: 4, name: 'Ada', amount_cents: 10000 },
    steps: { sum: { output: 7 }, classify: { output: { category: 'fix' } }, gate: { decision: 'approved' } },
    run: { id: 'wfr_1', workflow_id: 'wf_1', version: 1 },
    ws: '00000000-0000-4000-8000-000000000001',
    now: '2026-06-03T00:00:00.000Z',
    ...over,
  };
}

// ── unprefixed context resolution (the documented convention) ──

test('evaluate: inputs.<name> resolves unprefixed', async () => {
  assert.equal(await evaluate('inputs.x + inputs.y', ctx()), 7);
  assert.equal(await evaluate('inputs.name', ctx()), 'Ada');
});

test('evaluate: steps.<id>.output (+ nested) resolves unprefixed', async () => {
  assert.equal(await evaluate('steps.sum.output * 2', ctx()), 14);
  assert.equal(await evaluate('steps.classify.output.category', ctx()), 'fix');
});

test('evaluate: $-prefixed binding form also works (back-compat)', async () => {
  assert.equal(await evaluate('$inputs.x', ctx()), 3);
});

test('evaluate: run / ws / now are addressable', async () => {
  assert.equal(await evaluate('run.id', ctx()), 'wfr_1');
  assert.equal(await evaluate('ws', ctx()), '00000000-0000-4000-8000-000000000001');
  assert.equal(await evaluate('now', ctx()), '2026-06-03T00:00:00.000Z');
});

// ── the corruption regression: binding words inside string literals ──

test('evaluate: a string literal containing run/now/inputs/steps is NOT munged', async () => {
  // Pre-fix this returned "the $run is $now done".
  assert.equal(await evaluate("'the run is now done'", ctx()), 'the run is now done');
  assert.equal(await evaluate("'processing inputs for ' & inputs.name", ctx()), 'processing inputs for Ada');
  assert.equal(await evaluate("'steps remaining'", ctx()), 'steps remaining');
});

test('evaluate: a string built from a step output keeps literal prose intact', async () => {
  assert.equal(
    await evaluate("'category is ' & steps.classify.output.category & ' — run now'", ctx()),
    'category is fix — run now',
  );
});

// ── boolean guards (when / branch.cases) ──

test('evaluateBool: literal true / comparisons', async () => {
  assert.equal(await evaluateBool('true', ctx()), true);
  assert.equal(await evaluateBool('inputs.x > 5', ctx()), false);
  assert.equal(await evaluateBool('inputs.amount_cents >= 10000', ctx()), true);
  assert.equal(await evaluateBool('steps.gate.decision = "approved"', ctx()), true);
});

test('evaluateBool: non-true (truthy-but-not-true) is false', async () => {
  // Only strict boolean true passes — a number/string/object guard is false.
  assert.equal(await evaluateBool('inputs.x', ctx()), false);
  assert.equal(await evaluateBool('inputs.name', ctx()), false);
});

// ── interpolate: whole-value typing + mixed strings + literal safety ──

test('interpolate: whole-value placeholder returns the NATIVE type', async () => {
  assert.equal(await interpolate('${inputs.amount_cents}', ctx()), 10000); // number, not "10000"
  assert.deepEqual(await interpolate('${steps.classify.output}', ctx()), { category: 'fix' });
});

test('interpolate: mixed string concatenates (and keeps surrounding prose)', async () => {
  assert.equal(await interpolate('amount is ${inputs.amount_cents} cents', ctx()), 'amount is 10000 cents');
  // prose that happens to contain binding words is untouched outside ${...}
  assert.equal(await interpolate('the run is now ${steps.gate.decision}', ctx()), 'the run is now approved');
});
