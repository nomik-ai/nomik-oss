#!/usr/bin/env tsx
// historyBudget — the fix for the deepseek-v4-flash context-overflow brick. Pure functions over
// Anthropic.MessageParam[]; no API calls. Locks: (1) prior-turn thinking is stripped but the
// trailing turn keeps its thinking, (2) the cap snaps to a user-text boundary, (3) gemini-shaped
// transcripts are left untouched.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import {
  isAnthropicShape, stripCompletedThinking, trimToBudget, boundAnthropicHistory, estimateTokens, consolidateAnchor,
  summarizeAndAnchor, boundAnthropicHistoryAsync,
} from '../src/resilience/historyBudget';

type Msg = Anthropic.MessageParam;
const user = (t: string): Msg => ({ role: 'user', content: t });
const think = (t: string, a: string): Msg => ({
  role: 'assistant',
  content: [{ type: 'thinking', thinking: t, signature: 'sig' }, { type: 'text', text: a }] as Anthropic.ContentBlockParam[],
});
const hasThinking = (m: Msg) => Array.isArray(m.content) && m.content.some((b) => (b as { type?: string }).type === 'thinking');

test('isAnthropicShape: {role,content} yes, {role,parts} no', () => {
  assert.equal(isAnthropicShape([user('hi')]), true);
  assert.equal(isAnthropicShape([{ role: 'user', parts: [{ text: 'hi' }] }]), false); // gemini
  assert.equal(isAnthropicShape([]), false);
  assert.equal(isAnthropicShape('nope' as unknown), false);
});

test('stripCompletedThinking: drops thinking from every assistant EXCEPT the last message', () => {
  const msgs = [user('q1'), think('long reasoning 1', 'a1'), user('q2'), think('long reasoning 2', 'a2')];
  const out = stripCompletedThinking(msgs);
  assert.equal(hasThinking(out[1]), false, 'completed turn thinking stripped');
  assert.equal(hasThinking(out[3]), true, 'trailing turn keeps thinking (may be in-flight)');
  // text content survives the strip
  assert.deepEqual((out[1].content as Anthropic.ContentBlockParam[]).map((b) => (b as { type?: string }).type), ['text']);
});

test('stripCompletedThinking: returns same reference when nothing to strip', () => {
  const msgs = [user('q1'), { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } as Msg];
  assert.equal(stripCompletedThinking(msgs), msgs);
});

test('trimToBudget: keeps recent turns under budget, starting on a user-text turn', () => {
  const msgs: Msg[] = [];
  for (let i = 0; i < 50; i++) { msgs.push(user(`question ${i} ${'x'.repeat(400)}`), think('t', `answer ${i}`)); }
  const before = estimateTokens(msgs);
  const budget = Math.floor(before / 4);
  const out = trimToBudget(msgs, budget);
  assert.ok(estimateTokens(out) <= budget, 'result is under budget');
  assert.equal(out[0].role, 'user', 'starts on a user turn (no orphaned tool_result)');
  assert.ok(out.length < msgs.length, 'actually dropped oldest turns');
});

test('estimateTokens: CJK history is NOT under-counted (multilingual fix) + the cap bounds it', () => {
  // 200 turns of Japanese. The legacy chars/4 under-counted CJK ~3–4× → the gate said "fits" when
  // it didn't (silent context overflow). The script-aware estimate must exceed chars/4 here…
  const msgs: Msg[] = [];
  for (let i = 0; i < 200; i++) msgs.push(user(`質問 ${i} ${'あ'.repeat(200)}`), { role: 'assistant', content: [{ type: 'text', text: `回答 ${i}` }] } as Msg);
  const legacyChars4 = Math.ceil(JSON.stringify(msgs).length / 4);
  assert.ok(estimateTokens(msgs) > legacyChars4, 'CJK must not be under-counted vs chars/4');
  // …and the cap (trimToBudget), using the SAME token model as the gate, brings CJK under budget —
  // the post-condition that was VIOLATED before, when a char-budget cap kept ~4× too much CJK.
  const budget = 20_000;
  const trimmed = trimToBudget(msgs, budget);
  assert.ok(estimateTokens(trimmed) <= budget, 'CJK history is actually bounded under the token budget');
  assert.ok(trimmed.length < msgs.length, 'dropped oldest CJK turns');
  assert.equal(trimmed[0].role, 'user', 'snaps to a user turn');
});

test('boundAnthropicHistory: strips thinking + caps; no-op on gemini shape', () => {
  // Build a thinking-dominant history that is over budget.
  const msgs: Msg[] = [];
  for (let i = 0; i < 200; i++) { msgs.push(user(`q${i}`), think('R'.repeat(2000), `a${i}`)); }
  const budget = 20_000;
  const bounded = boundAnthropicHistory(msgs, budget) as Msg[];
  assert.ok(estimateTokens(bounded) <= budget, 'bounded under budget');
  // every assistant except possibly the last has no thinking
  for (let i = 0; i < bounded.length - 1; i++) assert.equal(hasThinking(bounded[i]), false);

  // gemini-shaped input is returned untouched (by reference)
  const gem = [{ role: 'user', parts: [{ text: 'hi' }] }] as unknown as Msg[];
  assert.equal(boundAnthropicHistory(gem, budget), gem);
});

test('consolidateAnchor: preserves user+assistant text as a [user,assistant] pair', () => {
  const evicted: Msg[] = [user('the codename is ZEBRA-9-OMEGA'), { role: 'assistant', content: [{ type: 'text', text: 'noted' }] } as Msg];
  const anchor = consolidateAnchor(evicted, 40_000)!;
  assert.equal(anchor.length, 2);
  assert.equal(anchor[0].role, 'user');
  assert.equal(anchor[1].role, 'assistant');
  assert.match(String(anchor[0].content), /ZEBRA-9-OMEGA/);
  assert.match(String(anchor[0].content), /noted/);
});

test('boundAnthropicHistory: a fact in an EVICTED early turn SURVIVES in the anchor (tier-2.5)', () => {
  const msgs: Msg[] = [user('PLANT: the codename is ZEBRA-9-OMEGA'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } as Msg];
  // bury it under a lot of bulk so the cap must evict the early plant
  for (let i = 0; i < 400; i++) { msgs.push(user(`step ${i} ${'x'.repeat(300)}`), { role: 'assistant', content: [{ type: 'text', text: `done ${i}` }] } as Msg); }
  const budget = 20_000;
  const bounded = boundAnthropicHistory(msgs, budget) as Msg[];
  const head = String((bounded[0].content as unknown) ?? '');
  assert.match(head, /ZEBRA-9-OMEGA/, 'the evicted early fact is preserved in the head anchor');
  assert.equal(bounded[0].role, 'user');
  assert.equal(bounded[1].role, 'assistant');
  // alternation after the anchor stays valid (anchor-assistant → suffix-user)
  assert.equal(bounded[2].role, 'user');
});

// ── Tier-3 living summary ─────────────────────────────────────────────────────
// A fake summarizer that MERGES: it accumulates every IDENT-NN token across chunks onto the prior summary.
const mergeSummarizer = async (_sys: string, user: string): Promise<string | null> => {
  const prev = (user.match(/PRIOR SUMMARY:\n([\s\S]*?)\n\nNEW/) || [])[1] || '';
  const chunk = (user.split('NEW TRANSCRIPT TO MERGE IN:\n')[1]) || '';
  const facts = chunk.match(/[A-Z]+-\d+/g) || [];
  const base = prev === '(none yet)' ? '' : prev;
  return `${base} ${facts.join(' ')}`.trim();
};

test('summarizeAndAnchor: builds a [user,assistant] anchor carrying the summary', async () => {
  const evicted: Msg[] = [user('the code is KEEP-42'), { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } as Msg];
  const anchor = (await summarizeAndAnchor(evicted, mergeSummarizer))!;
  assert.equal(anchor.length, 2);
  assert.equal(anchor[0].role, 'user');
  assert.match(String(anchor[0].content), /KEEP-42/);
  assert.match(String(anchor[0].content), /Conversation summary so far/);
});

test('summarizeAndAnchor: MERGES facts across multiple chunks (merge-not-regenerate)', async () => {
  process.env.WORKER_HISTORY_SUMMARY_CHUNK_CHARS = '60'; // force several chunks
  const evicted: Msg[] = [user('alpha FACT-1 ' + 'x'.repeat(80)), user('beta FACT-2 ' + 'y'.repeat(80)), user('gamma FACT-3 ' + 'z'.repeat(80))];
  const anchor = (await summarizeAndAnchor(evicted, mergeSummarizer))!;
  delete process.env.WORKER_HISTORY_SUMMARY_CHUNK_CHARS;
  const text = String(anchor[0].content);
  assert.match(text, /FACT-1/); assert.match(text, /FACT-2/); assert.match(text, /FACT-3/);
});

test('summarizeAndAnchor: fail-open — summarizer returning null yields null', async () => {
  const evicted: Msg[] = [user('hello')];
  assert.equal(await summarizeAndAnchor(evicted, async () => null), null);
});

test('boundAnthropicHistoryAsync: over budget → LLM anchor; null summarizer → deterministic fallback', async () => {
  const msgs: Msg[] = [user('PLANT: secret is MIDDLE-77')];
  for (let i = 0; i < 300; i++) msgs.push(user(`step ${i} ${'x'.repeat(300)}`), { role: 'assistant', content: [{ type: 'text', text: `done ${i}` }] } as Msg);
  const budget = 15_000;
  const llm = await boundAnthropicHistoryAsync(msgs, budget, mergeSummarizer) as Msg[];
  assert.match(String(llm[0].content), /MIDDLE-77/, 'LLM anchor preserves the fact');
  assert.match(String(llm[0].content), /Conversation summary so far/);
  const det = await boundAnthropicHistoryAsync(msgs, budget, null) as Msg[];
  assert.match(String(det[0].content), /HISTORICAL TRANSCRIPT/, 'null summarizer → deterministic anchor');
});

test('boundAnthropicHistoryAsync: under budget → no anchor (passes through stripped)', async () => {
  const msgs: Msg[] = [user('q'), { role: 'assistant', content: [{ type: 'text', text: 'a' }] } as Msg];
  const out = await boundAnthropicHistoryAsync(msgs, 1_000_000, mergeSummarizer) as Msg[];
  assert.equal(out.length, 2);
});
