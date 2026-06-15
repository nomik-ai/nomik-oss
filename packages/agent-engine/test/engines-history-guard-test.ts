#!/usr/bin/env tsx
// Layer A — history-integrity guard (D-HEAL-1/2/3). Locks the 2026-05-26 incident: a tool_use
// without its tool_result (anywhere in history) is repaired before it can 400 the provider.
// No API calls. Pure function over Anthropic.MessageParam[].

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { anthropicHistoryGuard, openaiHistoryGuard, geminiHistoryGuard } from '../src/resilience/historyGuard';

type M = Anthropic.MessageParam;
const repair = (m: M[]) => anthropicHistoryGuard.repair(m);

// Assert the invariant holds: every tool_use is answered by a tool_result in the IMMEDIATELY
// following user message, and there is no orphan tool_result.
function assertValid(messages: M[]): void {
  let pending: string[] = [];
  for (const msg of messages) {
    const blocks = (typeof msg.content === 'string' ? [] : msg.content) as any[];
    if (msg.role === 'assistant') {
      assert.equal(pending.length, 0, `unanswered tool_use before assistant turn: ${pending}`);
      pending = blocks.filter((b) => b?.type === 'tool_use').map((b) => b.id);
    } else if (msg.role === 'user') {
      const results = blocks.filter((b) => b?.type === 'tool_result').map((b) => b.tool_use_id);
      for (const id of pending) assert.ok(results.includes(id), `tool_use ${id} not answered by next user message`);
      for (const id of results) assert.ok(pending.includes(id), `orphan tool_result ${id}`);
      pending = [];
    }
  }
  assert.equal(pending.length, 0, `trailing unanswered tool_use: ${pending}`);
}

const toolUse = (id: string): M => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { path: '/x' } }] });
const toolResult = (id: string): M => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] });
const userText = (t: string): M => ({ role: 'user', content: t });
const asstText = (t: string): M => ({ role: 'assistant', content: [{ type: 'text', text: t }] });

test('valid history is returned UNCHANGED (same reference, idempotent)', () => {
  const h: M[] = [userText('read it'), toolUse('toolu_1'), toolResult('toolu_1'), asstText('done')];
  const r = repair(h);
  assert.equal(r.repaired, 0);
  assert.equal(r.dropped, 0);
  assert.equal(r.messages, h); // same reference — no churn on clean input
});

test('THE INCIDENT: orphan tool_use followed by a user text (mid-history) is repaired', () => {
  // messages.20-style: assistant tool_use, then the NEXT user turn arrives with no tool_result.
  const h: M[] = [userText('read the pdf'), toolUse('toolu_01GjbY'), userText('are you able to read this?')];
  const r = repair(h);
  assert.equal(r.repaired, 1);
  assertValid(r.messages);
  // The synthetic result was PREPENDED to the following user message, original text preserved.
  const fixed = r.messages[2];
  const blocks = fixed.content as any[];
  assert.equal(blocks[0].type, 'tool_result');
  assert.equal(blocks[0].tool_use_id, 'toolu_01GjbY');
  assert.equal(blocks[0].is_error, true);
  assert.ok(blocks.some((b) => b.type === 'text' && b.text === 'are you able to read this?'));
});

test('trailing orphan tool_use (max_tokens cutoff) gets a synthetic user result appended', () => {
  const h: M[] = [userText('go'), toolUse('toolu_trail')];
  const r = repair(h);
  assert.equal(r.repaired, 1);
  assertValid(r.messages);
  assert.equal(r.messages.length, 3);
  assert.equal(r.messages[2].role, 'user');
});

test('orphan tool_use directly followed by another assistant turn → result inserted between', () => {
  const h: M[] = [userText('go'), toolUse('toolu_a'), asstText('moving on')];
  const r = repair(h);
  assert.equal(r.repaired, 1);
  assertValid(r.messages);
  assert.equal(r.messages[2].role, 'user'); // synthetic results inserted before the 2nd assistant
  assert.equal(r.messages[3].role, 'assistant');
});

test('partial: assistant emits 2 tool_use, user answers only 1 → missing one synthesized', () => {
  const h: M[] = [
    userText('go'),
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} },
      { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: {} },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
  ];
  const r = repair(h);
  assert.equal(r.repaired, 1);
  assertValid(r.messages);
});

test('orphan tool_result (result with no preceding tool_use) is dropped', () => {
  const h: M[] = [userText('hi'), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'x' }, { type: 'text', text: 'keep me' }] }];
  const r = repair(h);
  assert.equal(r.dropped, 1);
  assertValid(r.messages);
  const kept = r.messages[1].content as any[];
  assert.ok(kept.every((b) => b.type !== 'tool_result'));
  assert.ok(kept.some((b) => b.type === 'text' && b.text === 'keep me'));
});

test('idempotent: repairing twice yields the same valid result', () => {
  const h: M[] = [userText('read'), toolUse('toolu_x'), userText('and this?')];
  const once = repair(h).messages;
  const twice = repair(once);
  assert.equal(twice.repaired, 0);
  assert.equal(twice.dropped, 0);
  assert.equal(twice.messages, once); // already clean → same reference
});

test('string-content user message is converted to blocks when prepending a synthetic result', () => {
  const h: M[] = [toolUse('toolu_s'), userText('plain string content')];
  const r = repair(h);
  assertValid(r.messages);
  assert.ok(Array.isArray(r.messages[1].content));
});

// ── OpenAI / Codex adapter ──────────────────────────────────────────────────────────────────────
test('openai: assistant tool_calls with no following tool message → synthetic tool message', () => {
  const h: any[] = [
    { role: 'user', content: 'go' },
    { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{}' } }] },
    { role: 'user', content: 'next' }, // no tool answer → orphan
  ];
  const r = openaiHistoryGuard.repair(h);
  assert.equal(r.repaired, 1);
  const toolMsg = r.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_1');
  assert.ok(toolMsg, 'synthetic tool message for call_1');
});

test('openai: a fully-answered history is returned unchanged', () => {
  const h: any[] = [
    { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'R', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
  ];
  const r = openaiHistoryGuard.repair(h);
  assert.equal(r.repaired, 0);
  assert.equal(r.messages, h);
});

test('openai: orphan tool message (no matching call) is dropped', () => {
  const h: any[] = [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 'ghost', content: 'x' }];
  const r = openaiHistoryGuard.repair(h);
  assert.equal(r.dropped, 1);
});

// ── Gemini adapter ──────────────────────────────────────────────────────────────────────────────
test('gemini: model functionCall with no functionResponse → synthetic response', () => {
  const h: any[] = [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { id: 'fc1', name: 'Read' } }] },
    { role: 'user', parts: [{ text: 'next' }] }, // no functionResponse → orphan
  ];
  const r = geminiHistoryGuard.repair(h);
  assert.equal(r.repaired, 1);
  const answered = r.messages.find((c: any) => c.parts.some((p: any) => p.functionResponse?.id === 'fc1'));
  assert.ok(answered, 'synthetic functionResponse for fc1');
});

test('gemini: a fully-answered history is returned unchanged', () => {
  const h: any[] = [
    { role: 'model', parts: [{ functionCall: { id: 'fc1', name: 'R' } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'fc1', name: 'R', response: { result: 'ok' } } }] },
  ];
  const r = geminiHistoryGuard.repair(h);
  assert.equal(r.repaired, 0);
  assert.equal(r.messages, h);
});

// ── D-HEAL-15: tool-reference reconciliation (connector rename/revoke) ───────────────────────────
test('anthropic reconcile: tool_use for a now-unavailable tool is degraded to text, history stays valid', () => {
  // This is the grp.f818bc2d incident: a connector tool renamed away (google_workspace_gmail_api).
  const h: M[] = [
    userText('search my email'),
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'google_workspace_gmail_api', input: { q: 'x' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'stale result' }] },
  ];
  const r = anthropicHistoryGuard.repair(h, new Set(['Read', 'google_workspace_search_emails']));
  assert.equal(r.reconciled, 1);
  assertValid(r.messages);
  const s = JSON.stringify(r.messages);
  assert.ok(!s.includes('"type":"tool_use"'), 'tool_use degraded to text');
  assert.ok(!s.includes('"type":"tool_result"'), 'tool_result degraded to text');
  assert.match(s, /no longer available/);
});

test('anthropic reconcile: an available tool is left intact (no-op)', () => {
  const h: M[] = [userText('go'), toolUse('toolu_ok'), toolResult('toolu_ok')]; // toolUse name = "Read"
  const r = anthropicHistoryGuard.repair(h, new Set(['Read']));
  assert.equal(r.reconciled, 0);
  assert.equal(r.messages, h);
});

test('openai reconcile: degraded tool_call removed + noted; orphan tool message dropped', () => {
  const h: any[] = [
    { role: 'user', content: 'go' },
    { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'gmail_api', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'stale' },
  ];
  const r = openaiHistoryGuard.repair(h, new Set(['Read']));
  assert.equal(r.reconciled, 1);
  const s = JSON.stringify(r.messages);
  assert.ok(!s.includes('"tool_calls"'), 'degraded tool_call removed');
  assert.ok(!s.includes('"role":"tool"'), 'orphan tool message dropped');
  assert.match(s, /now-unavailable/);
});

test('gemini reconcile: degraded functionCall + functionResponse degraded to text', () => {
  const h: any[] = [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: [{ functionCall: { id: 'fc1', name: 'gmail_api', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'fc1', name: 'gmail_api', response: { result: 'stale' } } }] },
  ];
  const r = geminiHistoryGuard.repair(h, new Set(['Read']));
  assert.equal(r.reconciled, 1);
  const s = JSON.stringify(r.messages);
  assert.ok(!s.includes('functionCall'), 'functionCall degraded to text');
  assert.ok(!s.includes('functionResponse'), 'functionResponse degraded to text');
});
