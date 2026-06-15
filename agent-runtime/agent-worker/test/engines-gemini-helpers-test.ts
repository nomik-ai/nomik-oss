#!/usr/bin/env tsx
// Layer A — gemini.engine pure helpers (toGeminiTools, trimTrailingFunctionCall). No API calls.
// Locks the iso-perimeter parity: gemini exposes the SAME registry tools as functionDeclarations.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toGeminiTools, trimTrailingFunctionCall } from '@nomik/agent-engine';
import { ToolRegistry } from '@nomik/agent-engine';
import { ReadTool } from '../src/tools/Read';
import { ToolSearchTool } from '@nomik/agent-engine';

test('toGeminiTools: registry tools → one functionDeclarations entry', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  const tools = toGeminiTools(r);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].functionDeclarations.length, 1);
  assert.equal(tools[0].functionDeclarations[0].name, 'Read');
  assert.ok(tools[0].functionDeclarations[0].description);
  assert.ok(tools[0].functionDeclarations[0].parameters);
});

test('toGeminiTools: SKIPS Anthropic server tools (tool_search is not a Gemini functionDeclaration)', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  r.register(ToolSearchTool);
  const tools = toGeminiTools(r);
  const names = tools[0].functionDeclarations.map((d) => d.name);
  assert.deepEqual(names, ['Read']);
});

test('toGeminiTools: applies the schema sanitizer (drops minimum/etc.)', () => {
  const r = new ToolRegistry();
  r.register({
    name: 'X', description: 'x',
    inputSchema: { type: 'object', properties: { n: { type: 'integer', minimum: 1 } }, required: ['n'] },
    execute: async () => ({ content: 'ok' }),
  });
  const params = toGeminiTools(r)[0].functionDeclarations[0].parameters as { properties: Record<string, Record<string, unknown>> };
  assert.equal(params.properties.n.minimum, undefined);
  assert.equal(params.properties.n.type, 'integer');
});

test('toGeminiTools: empty registry → [] (no tools[] entry)', () => {
  assert.deepEqual(toGeminiTools(new ToolRegistry()), []);
});

// googleSearch grounding was DROPPED — web search is now the agnostic in-process web_search tool
// (a functionDeclaration), so Gemini reaches the web like every engine. codeExecution stays (a
// distinct capability, not a web tool). See AGNOSTIC-WEB-TOOLS-SPEC.md §5.7.
test('toGeminiTools: serverTools=true appends codeExecution (no googleSearch grounding)', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  const tools = toGeminiTools(r, true) as Array<Record<string, unknown>>;
  assert.ok(tools.some((t) => 'functionDeclarations' in t), 'keeps the function declarations');
  assert.ok(tools.some((t) => 'codeExecution' in t), 'adds code_execution');
  assert.ok(!tools.some((t) => 'googleSearch' in t), 'googleSearch grounding is retired');
});

test('toGeminiTools: serverTools defaults off → no native server tools', () => {
  const r = new ToolRegistry();
  r.register(ReadTool);
  const tools = toGeminiTools(r) as Array<Record<string, unknown>>;
  assert.ok(!tools.some((t) => 'googleSearch' in t));
  assert.ok(!tools.some((t) => 'codeExecution' in t));
});

test('toGeminiTools: serverTools=true with empty registry → just codeExecution', () => {
  const tools = toGeminiTools(new ToolRegistry(), true) as Array<Record<string, unknown>>;
  assert.ok(!tools.some((t) => 'functionDeclarations' in t), 'no empty functionDeclarations entry');
  assert.ok(tools.some((t) => 'codeExecution' in t));
  assert.ok(!tools.some((t) => 'googleSearch' in t));
});

test('trimTrailingFunctionCall: drops a trailing orphaned model functionCall turn', () => {
  const contents = [
    { role: 'user' as const, parts: [{ text: 'hi' }] },
    { role: 'model' as const, parts: [{ text: 'ok' }] },
    { role: 'model' as const, parts: [{ functionCall: { name: 'Read', args: {} } }] }, // orphan
  ];
  const out = trimTrailingFunctionCall(contents);
  assert.equal(out.length, 2);
  assert.equal(out[out.length - 1].parts[0].text, 'ok');
});

test('trimTrailingFunctionCall: leaves a clean history untouched (returns same ref)', () => {
  const contents = [
    { role: 'user' as const, parts: [{ text: 'hi' }] },
    { role: 'model' as const, parts: [{ text: 'done' }] },
  ];
  const out = trimTrailingFunctionCall(contents);
  assert.equal(out, contents); // same reference — no trim
});

test('trimTrailingFunctionCall: a functionCall ANSWERED by a following user turn is kept', () => {
  const contents = [
    { role: 'model' as const, parts: [{ functionCall: { name: 'Read', args: {} } }] },
    { role: 'user' as const, parts: [{ functionResponse: { name: 'Read', response: { result: 'x' } } }] },
  ];
  const out = trimTrailingFunctionCall(contents);
  assert.equal(out.length, 2); // last is the user functionResponse, not an orphan model call
});
