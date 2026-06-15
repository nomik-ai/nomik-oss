#!/usr/bin/env tsx
// Layer A — codex.engine pure helpers (mapFinishReason, toOpenAITools). No API calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapFinishReason, toOpenAITools } from '@nomik/agent-engine';
import { ToolRegistry } from '@nomik/agent-engine';
import { ReadTool } from '../src/tools/Read';
import { ToolSearchTool } from '@nomik/agent-engine';

test('mapFinishReason: stop → success', () => {
  assert.equal(mapFinishReason('stop'), 'success');
});

test('mapFinishReason: length → max_tokens', () => {
  assert.equal(mapFinishReason('length'), 'max_tokens');
});

test('mapFinishReason: content_filter → error', () => {
  assert.equal(mapFinishReason('content_filter'), 'error');
});

test('mapFinishReason: tool_calls/function_call should never reach this fn (loop continues)', () => {
  // Defensive — if it ever does, we fall through to 'success' (not great but loop has its own
  // exit path on toolCalls.length === 0; this branch is unreachable in normal flow).
  assert.equal(mapFinishReason('tool_calls'), 'success');
});

test('toOpenAITools: serializes in-process tools as {type:"function", function:{...}}', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  const defs = toOpenAITools(r);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].type, 'function');
  assert.equal(defs[0].function.name, 'Read');
  assert.ok(defs[0].function.description);
  assert.ok(defs[0].function.parameters);
});

test('toOpenAITools: SKIPS Anthropic server tools (tool_search — not OpenAI compatible)', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  r.register(ToolSearchTool);
  const defs = toOpenAITools(r);
  assert.equal(defs.length, 1);
  assert.equal(defs[0].function.name, 'Read');
  assert.equal(defs.some((d) => d.function.name === 'tool_search'), false);
});

test('toOpenAITools: applies the Anthropic-style schema sanitizer (drops minimum/etc.)', () => {
  const r = new ToolRegistry();
  r.register({
    name: 'X',
    description: 'X',
    inputSchema: {
      type: 'object',
      properties: { n: { type: 'integer', minimum: 1, maximum: 10 } },
      required: ['n'],
    },
    execute: async () => ({ content: 'ok' }),
  });
  const defs = toOpenAITools(r);
  const params = defs[0].function.parameters as { properties: Record<string, Record<string, unknown>> };
  assert.equal(params.properties.n.minimum, undefined);
  assert.equal(params.properties.n.maximum, undefined);
  assert.equal(params.properties.n.type, 'integer');
});
