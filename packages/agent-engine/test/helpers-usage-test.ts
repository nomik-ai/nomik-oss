#!/usr/bin/env tsx
// Regression gate for the cost-ledger token blindness: extractUsageTokens MUST
// pull real token volume from every engine's `usage` shape. The historical bug
// was that the worker read only camelCase + bare OpenAI keys, so the Claude
// engine (raw Anthropic snake_case `input_tokens`) logged tokensIn=0 forever.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractUsageTokens, reasoningRatio } from '../src/engines/usage';

test('Anthropic snake_case usage → nonzero in/out + cache (the Claude 0/0 regression)', () => {
  const u = {
    input_tokens: 1200,
    output_tokens: 350,
    cache_read_input_tokens: 9000,
    cache_creation_input_tokens: 400,
  };
  const t = extractUsageTokens(u);
  assert.equal(t.tokensIn, 1200, 'Anthropic input_tokens must map to tokensIn (was the 0 bug)');
  assert.equal(t.tokensOut, 350);
  assert.equal(t.tokensCacheRead, 9000);
  assert.equal(t.tokensCacheWrite, 400);
});

test('OpenAI usage → in/out + nested cached/reasoning tokens', () => {
  const u = {
    prompt_tokens: 800,
    completion_tokens: 120,
    prompt_tokens_details: { cached_tokens: 640 },
    completion_tokens_details: { reasoning_tokens: 64 },
  };
  const t = extractUsageTokens(u);
  assert.equal(t.tokensIn, 800);
  assert.equal(t.tokensOut, 120);
  assert.equal(t.tokensCacheRead, 640);
  assert.equal(t.tokensReasoning, 64);
});

test('Gemini camelCase usageMetadata → in/out + thoughts', () => {
  const u = { promptTokenCount: 500, candidatesTokenCount: 200, thoughtsTokenCount: 88 };
  const t = extractUsageTokens(u);
  assert.equal(t.tokensIn, 500);
  assert.equal(t.tokensOut, 200);
  assert.equal(t.tokensReasoning, 88);
});

test('missing / malformed usage → all zeros (never NaN, never negative)', () => {
  for (const u of [undefined, null, {}, { input_tokens: -5 }, { input_tokens: 'x' }]) {
    const t = extractUsageTokens(u);
    assert.equal(t.tokensIn, 0);
    assert.equal(t.tokensOut, 0);
    assert.equal(t.tokensCacheRead, 0);
    assert.equal(t.tokensCacheWrite, 0);
    assert.equal(t.tokensReasoning, 0);
  }
});

// 🧠 The self-aware routing signal — one formula, correct per provider's output-counting convention.
test('reasoningRatio: output-includes-reasoning (Anthropic/OpenAI) → reasoning/output', () => {
  assert.equal(reasoningRatio(50, 200, true), 0.25, 'reasoning/output when output already includes it');
  assert.equal(reasoningRatio(100, 100, true), 1, 'all-thinking turn → 1 (visible output = 0)');
  assert.equal(reasoningRatio(0, 200, true), 0, 'no thinking → 0');
});

test('reasoningRatio: output-excludes-reasoning (Gemini) → reasoning/(reasoning+output)', () => {
  assert.equal(reasoningRatio(50, 150, false), 0.25, 'thoughts/(thoughts+candidates)');
  assert.equal(reasoningRatio(100, 0, false), 1, 'pure thoughts → 1');
});

test('reasoningRatio: degenerate inputs → 0 (never NaN/negative/>1)', () => {
  for (const inc of [true, false]) {
    assert.equal(reasoningRatio(0, 0, inc), 0, 'no generation → 0 (no div-by-zero)');
    assert.equal(reasoningRatio(-5, 100, inc), 0, 'negative reasoning clamped → 0');
    assert.equal(reasoningRatio(10, -100, inc), 1, 'negative output clamped → reasoning is all that remains');
    const r = reasoningRatio(999, 10, inc);
    assert.ok(r >= 0 && r <= 1, `ratio in [0,1], got ${r}`);
  }
});
