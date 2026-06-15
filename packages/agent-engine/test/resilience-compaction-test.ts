#!/usr/bin/env tsx
// Layer A — context compaction / observation masking (D-HEAL-13). Pure; no API calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  maybeCompact,
  windowForModel,
  anthropicMasker,
  openaiMasker,
  geminiMasker,
  COMPACT_TRIGGER_PCT,
} from '../src/resilience/compaction';

const MASK_RE = /elided to save context/;

function anthropicHistory(n: number): any[] {
  const h: any[] = [];
  for (let i = 0; i < n; i++) {
    h.push({ role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }] });
    h.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `RESULT BODY ${i} `.repeat(50) }] });
  }
  return h;
}

test('anthropicMasker elides OLD tool-result bodies, keeps the most recent K', () => {
  const h = anthropicHistory(8);
  const r = anthropicMasker.mask(h, 3);
  assert.equal(r.maskedCount, 5); // 8 results - 3 kept
  assert.ok(r.maskedChars > 0);
  // recent 3 untouched
  const results = r.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content[0].content);
  assert.ok(MASK_RE.test(results[0]), 'oldest masked');
  assert.ok(!MASK_RE.test(results[results.length - 1]), 'newest kept full');
});

test('masking is idempotent — a second pass masks nothing new', () => {
  const once = anthropicMasker.mask(anthropicHistory(8), 3);
  const twice = anthropicMasker.mask(once.messages, 3);
  assert.equal(twice.maskedCount, 0);
});

test('maybeCompact is a no-op below the trigger %', () => {
  const h = anthropicHistory(8);
  const r = maybeCompact(h, { inputTokens: 1000, windowTokens: 1_000_000, masker: anthropicMasker });
  assert.equal(r.compacted, false);
  assert.equal(r.messages, h);
});

test('maybeCompact masks when at/above the trigger %', () => {
  const h = anthropicHistory(8);
  const inputTokens = Math.ceil(1_000_000 * COMPACT_TRIGGER_PCT) + 1;
  const r = maybeCompact(h, { inputTokens, windowTokens: 1_000_000, masker: anthropicMasker, keepRecent: 3 });
  assert.equal(r.compacted, true);
  assert.equal(r.maskedCount, 5);
  assert.ok(r.postTokens < r.preTokens);
});

test('openaiMasker masks old role:tool messages, keeps recent', () => {
  const h: any[] = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 5; i++) h.push({ role: 'tool', tool_call_id: `c${i}`, content: `BODY ${i} `.repeat(20) });
  const r = openaiMasker.mask(h, 2);
  assert.equal(r.maskedCount, 3);
});

test('geminiMasker masks old functionResponse parts, keeps recent', () => {
  const h: any[] = [];
  for (let i = 0; i < 5; i++) h.push({ role: 'user', parts: [{ functionResponse: { id: `f${i}`, name: 'R', response: { result: `BODY ${i} `.repeat(20) } } }] });
  const r = geminiMasker.mask(h, 2);
  assert.equal(r.maskedCount, 3);
});

test('windowForModel resolves by substring with a safe default', () => {
  assert.equal(windowForModel('claude-sonnet-4-6'), 1_000_000);
  assert.equal(windowForModel('claude-haiku-4-5'), 200_000);
  assert.equal(windowForModel('gemini-3.1-pro'), 1_000_000);
  assert.equal(windowForModel('totally-unknown'), 128_000);
});
