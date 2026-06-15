#!/usr/bin/env tsx
// Layer A — usdFrom pricing contract test.
//
// gemini + codex engines report only token counts; usdFrom() turns those into
// the per-turn USD that lands in the cost ledger. Wrong math here = wrong
// invoice / wrong budget enforcement / wrong $-cap alerts downstream.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usdFrom } from '../src/engines/pricing';

test('usdFrom: returns 0 for null/undefined usage', () => {
  assert.equal(usdFrom(null, 'claude-sonnet-4-6'), 0);
  assert.equal(usdFrom(undefined, 'claude-sonnet-4-6'), 0);
});

test('usdFrom: returns 0 when model is missing from the table', () => {
  // Unknown model — don't inflate the budget; emit 0 + let the budgeting
  // layer detect missing pricing.
  assert.equal(usdFrom({ inputTokens: 1000, outputTokens: 500 }, 'some-unknown-model-2099'), 0);
  assert.equal(usdFrom({ inputTokens: 1000, outputTokens: 500 }, ''), 0);
});

test('usdFrom: claude-sonnet-4-6 math is correct', () => {
  // Table: ['claude-sonnet-4-6', [3, 15]] → $3/MTok input, $15/MTok output.
  // 1000 in + 500 out = (1000 * 3 + 500 * 15) / 1e6 = (3000 + 7500) / 1e6 = 0.0105
  const cost = usdFrom({ inputTokens: 1000, outputTokens: 500 }, 'claude-sonnet-4-6');
  assert.equal(cost, 0.0105);
});

test('usdFrom: claude-haiku-4-5 math is correct', () => {
  // Table: ['claude-haiku-4-5-20251001', [1, 5]]
  // 2000 in + 1000 out = (2000 * 1 + 1000 * 5) / 1e6 = 7000 / 1e6 = 0.007
  const cost = usdFrom(
    { inputTokens: 2000, outputTokens: 1000 },
    'claude-haiku-4-5-20251001',
  );
  assert.equal(cost, 0.007);
});

test('usdFrom: gemini token-field aliases (promptTokenCount/candidatesTokenCount)', () => {
  // Gemini SDK uses camelCase aliases. Make sure usdFrom accepts them.
  // gemini-2.5-flash = [0.3, 1.2]
  // 1000 in + 500 out = (1000 * 0.3 + 500 * 1.2) / 1e6 = (300 + 600) / 1e6 = 0.0009
  const cost = usdFrom(
    { promptTokenCount: 1000, candidatesTokenCount: 500 },
    'gemini-2.5-flash',
  );
  assert.equal(cost, 0.0009);
});

test('usdFrom: openai snake_case aliases (prompt_tokens/completion_tokens)', () => {
  // gpt-5-codex = [1.25, 10]
  // 2000 in + 800 out = (2000 * 1.25 + 800 * 10) / 1e6 = (2500 + 8000) / 1e6 = 0.0105
  const cost = usdFrom(
    { prompt_tokens: 2000, completion_tokens: 800 },
    'gpt-5-codex',
  );
  assert.equal(cost, 0.0105);
});

test('usdFrom: thoughtsTokenCount (Gemini reasoning) charged at output rate', () => {
  // gemini-2.5-pro = [1.25, 10]
  // 1000 in + 200 thought + 300 out = (1000 * 1.25 + (200+300) * 10) / 1e6
  //                                  = (1250 + 5000) / 1e6 = 0.00625
  const cost = usdFrom(
    {
      promptTokenCount: 1000,
      candidatesTokenCount: 300,
      thoughtsTokenCount: 200,
    },
    'gemini-2.5-pro',
  );
  assert.equal(cost, 0.00625);
});

test('usdFrom: env override AGENT_PRICE_<MODEL_UPPER_SNAKE> wins', () => {
  // Force a known model to a custom rate via env and assert the override applies.
  const original = process.env.AGENT_PRICE_CLAUDE_SONNET_4_6;
  process.env.AGENT_PRICE_CLAUDE_SONNET_4_6 = '10,50'; // $10 in, $50 out / MTok
  try {
    const cost = usdFrom({ inputTokens: 1000, outputTokens: 500 }, 'claude-sonnet-4-6');
    // (1000 * 10 + 500 * 50) / 1e6 = (10000 + 25000) / 1e6 = 0.035
    assert.equal(cost, 0.035);
  } finally {
    if (original === undefined) delete process.env.AGENT_PRICE_CLAUDE_SONNET_4_6;
    else process.env.AGENT_PRICE_CLAUDE_SONNET_4_6 = original;
  }
});

test('usdFrom: malformed env override falls back to table', () => {
  const original = process.env.AGENT_PRICE_CLAUDE_SONNET_4_6;
  process.env.AGENT_PRICE_CLAUDE_SONNET_4_6 = 'not,numbers';
  try {
    const cost = usdFrom({ inputTokens: 1000, outputTokens: 500 }, 'claude-sonnet-4-6');
    // Falls back to [3, 15] → 0.0105
    assert.equal(cost, 0.0105);
  } finally {
    if (original === undefined) delete process.env.AGENT_PRICE_CLAUDE_SONNET_4_6;
    else process.env.AGENT_PRICE_CLAUDE_SONNET_4_6 = original;
  }
});

test('usdFrom: zero tokens → zero cost', () => {
  assert.equal(usdFrom({ inputTokens: 0, outputTokens: 0 }, 'claude-sonnet-4-6'), 0);
});

test('usdFrom: anthropic cache_read at 0.1x input rate', () => {
  // claude-sonnet-4-6 = [3, 15]. cache_read multiplier = 0.1x input → 0.3/MTok.
  // 1000 in + 500 out + 10_000 cache_read
  //   = (1000*3 + 500*15 + 10_000*3*0.1) / 1e6
  //   = (3000 + 7500 + 3000) / 1e6 = 0.0135
  const cost = usdFrom(
    { inputTokens: 1000, outputTokens: 500, cacheReadInputTokens: 10_000 },
    'claude-sonnet-4-6',
  );
  assert.equal(cost, 0.0135);
});

test('usdFrom: anthropic cache_creation at 1.25x input rate', () => {
  // claude-sonnet-4-6 = [3, 15]. cache_creation multiplier = 1.25x input → 3.75/MTok.
  // 1000 in + 500 out + 4_000 cache_creation
  //   = (1000*3 + 500*15 + 4_000*3*1.25) / 1e6
  //   = (3000 + 7500 + 15000) / 1e6 = 0.0255
  const cost = usdFrom(
    { inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 4_000 },
    'claude-sonnet-4-6',
  );
  assert.equal(cost, 0.0255);
});

test('usdFrom: anthropic snake_case cache fields also work', () => {
  // Same as above but raw Anthropic SDK snake_case field names.
  const cost = usdFrom(
    {
      inputTokens: 1000,
      outputTokens: 500,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 4_000,
    },
    'claude-sonnet-4-6',
  );
  // 0.0105 base + 0.003 cache_read + 0.015 cache_creation = 0.0285
  assert.equal(cost, 0.0285);
});

test('usdFrom: gemini cachedContentTokenCount NOT double-counted', () => {
  // Gemini's cachedContentTokenCount is a SUBSET of promptTokenCount — already
  // billed in the input cost — so usdFrom must NOT apply the Anthropic 0.1x
  // multiplier on top. Result should match the no-cache case exactly.
  const cost = usdFrom(
    { promptTokenCount: 1000, candidatesTokenCount: 500, cachedContentTokenCount: 600 },
    'gemini-2.5-flash',
  );
  assert.equal(cost, 0.0009); // same as the no-cache gemini test above
});
