#!/usr/bin/env tsx
// Layer A — claude.engine pure helpers (withTipCache, mapStopReason, subAgentSystemPrompt).
// No API calls, no MCP spawns. Locks the D-CLI-6 layered cache tagging shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { withTipCache, mapStopReason, subAgentSystemPrompt } from '../src/engines/claude.engine';

test('withTipCache: empty input returns empty (no crash, no tagging)', () => {
  const out = withTipCache([]);
  assert.deepEqual(out, []);
});

test('withTipCache: string content becomes array with cache_control on the (only) text block', () => {
  const input: Anthropic.MessageParam[] = [{ role: 'user', content: 'hello' }];
  const out = withTipCache(input);
  assert.equal(out.length, 1);
  const blocks = out[0].content as Array<{ type: string; text?: string; cache_control?: unknown }>;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[0].text, 'hello');
  assert.deepEqual(blocks[0].cache_control, { type: 'ephemeral' });
});

test('withTipCache: input is NOT mutated (returns a new array)', () => {
  const input: Anthropic.MessageParam[] = [{ role: 'user', content: 'hello' }];
  const snapshot = JSON.parse(JSON.stringify(input));
  withTipCache(input);
  assert.deepEqual(input, snapshot);
});

test('withTipCache: array content tags the LAST block only', () => {
  const input: Anthropic.MessageParam[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
        { type: 'text', text: 'tip' },
      ],
    },
  ];
  const out = withTipCache(input);
  const blocks = out[0].content as Array<{ type: string; text?: string; cache_control?: unknown }>;
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].cache_control, undefined);
  assert.equal(blocks[1].cache_control, undefined);
  assert.deepEqual(blocks[2].cache_control, { type: 'ephemeral' });
});

test('withTipCache: prior messages pass through unchanged', () => {
  const input: Anthropic.MessageParam[] = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    { role: 'user', content: 'tip' },
  ];
  const out = withTipCache(input);
  assert.equal(out.length, 3);
  // First two unchanged
  assert.deepEqual(out[0], input[0]);
  assert.deepEqual(out[1], input[1]);
  // Last gets cache_control on its text block
  const lastBlocks = out[2].content as Array<{ cache_control?: unknown }>;
  assert.deepEqual(lastBlocks[0].cache_control, { type: 'ephemeral' });
});

test('withTipCache: array with empty content array passes through unchanged', () => {
  const input: Anthropic.MessageParam[] = [{ role: 'user', content: [] }];
  const out = withTipCache(input);
  assert.deepEqual(out, input);
});

test('mapStopReason: end_turn → success', () => {
  assert.equal(mapStopReason('end_turn'), 'success');
});

test('mapStopReason: max_tokens stays max_tokens', () => {
  assert.equal(mapStopReason('max_tokens'), 'max_tokens');
});

test('mapStopReason: refusal stays refusal', () => {
  assert.equal(mapStopReason('refusal'), 'refusal');
});

test('mapStopReason: pause_turn stays pause_turn', () => {
  assert.equal(mapStopReason('pause_turn'), 'pause_turn');
});

test('mapStopReason: tool_use (unexpected here) → error', () => {
  // tool_use is handled by the loop continuation, never reaches mapStopReason in normal flow;
  // if it ever does, surface as error so the loop fails loud.
  assert.equal(mapStopReason('tool_use'), 'error');
});

test('mapStopReason: null → error', () => {
  assert.equal(mapStopReason(null), 'error');
});

test('subAgentSystemPrompt: includes the agent type', () => {
  const out = subAgentSystemPrompt('code-reviewer', 'parent rules');
  assert.match(out, /SUB-AGENT \(type: "code-reviewer"\)/);
});

test('subAgentSystemPrompt: inherits the parent system prompt', () => {
  const parent = 'You always speak in haiku.';
  const out = subAgentSystemPrompt('general-purpose', parent);
  assert.match(out, /You always speak in haiku\./);
});

test('subAgentSystemPrompt: tells the sub-agent intermediate tool calls are not visible', () => {
  const out = subAgentSystemPrompt('any', '');
  assert.match(out, /NOT visible to the parent/);
});
