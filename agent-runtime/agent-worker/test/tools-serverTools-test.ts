#!/usr/bin/env tsx
// Layer A — server-tool declarations. web_search/web_fetch MOVED to agnostic in-process built-ins
// (tools/WebSearch.ts + tools/WebFetch.ts) so every engine reaches the web identically; SERVER_TOOLS
// now holds only Anthropic-hosted tools, and the sole remaining one — the Tool Search Tool — is
// registered separately by the engine when defer_loading activates. The registry forwards a server
// tool's apiOverride verbatim into the tools[] array. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md §5.7.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolRegistry } from '@nomik/agent-engine';
import { SERVER_TOOLS, ToolSearchTool } from '@nomik/agent-engine';
import { WebSearchTool } from '../src/tools/WebSearch';
import { WebFetchTool } from '../src/tools/WebFetch';
import type { ToolCtx } from '@nomik/agent-engine';

const NOOP_CTX: ToolCtx = {
  agentId: 'a', threadId: 't', workspaceId: 'w', toolUseId: 'tu',
  cwd: '/tmp', memDir: '/tmp/mem',
};

test('SERVER_TOOLS is empty — web tools moved to in-process built-ins; the engine registerAll is a no-op', () => {
  assert.equal(SERVER_TOOLS.length, 0);
});

test('ToolSearchTool: marked as serverTool, with the BM25 apiOverride', () => {
  assert.equal(ToolSearchTool.serverTool, true);
  assert.deepEqual(ToolSearchTool.apiOverride, { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' });
});

test('web_search / web_fetch are now in-process tools (NOT server tools), with real schemas', () => {
  assert.equal(WebSearchTool.name, 'web_search');
  assert.equal(WebFetchTool.name, 'web_fetch');
  assert.ok(!WebSearchTool.serverTool);
  assert.ok(!WebFetchTool.serverTool);
  assert.equal((WebSearchTool.inputSchema as { type?: string }).type, 'object');
  assert.equal((WebFetchTool.inputSchema as { type?: string }).type, 'object');
});

test('ToolSearchTool survives ToolRegistry.toApiSchema verbatim (apiOverride forwarded)', () => {
  const r = new ToolRegistry();
  r.register(ToolSearchTool);
  const defs = r.toApiSchema();
  assert.equal(defs.length, 1);
  assert.deepEqual(defs[0], { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' });
});

test('web tools short-circuit before any network call when their input is invalid', async () => {
  // missing query → errorResult before callWeb
  const s = await WebSearchTool.execute({}, NOOP_CTX);
  assert.equal(s.isError, true);
  // un-provenanced URL → errorResult before callWeb (anti-exfiltration gate)
  const f = await WebFetchTool.execute({ url: 'https://example.com' }, NOOP_CTX);
  assert.equal(f.isError, true);
});
