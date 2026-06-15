// Anthropic-hosted server tools (D-CLI-2). These run on Anthropic's infrastructure — we declare
// them in the tools[] array of the request, and the API executes them server-side, returning
// results directly to us as part of the assistant message. No local execute() needed; the
// ToolRegistry's serverTool flag routes around dispatch for these.
//
// Pricing reminder (May 2026): web_search ~$10/1000 searches as a per-use fee on top of tokens.
// Web_fetch is included with tokens, no separate fee. Models supporting these include Claude
// Sonnet 4.5, Opus 4.5+, Haiku 4.5.

import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult } from './types';

/** Defensive guard — the registry routes server tools around execute(); this body is unreachable
 *  in the normal flow. If it ever runs, surface a clear isError. */
async function serverToolGuard(_input: unknown, _ctx: ToolCtx): Promise<ToolResult> {
  return errorResult('Server tool dispatched locally — registry routing bug');
}

// web_search / web_fetch are NO LONGER Anthropic server tools — they moved to AGNOSTIC in-process
// client tools (tools/WebSearch.ts + tools/WebFetch.ts) backed by self-hosted SearXNG, so EVERY
// engine (claude/gemini/deepseek/openai) gets them identically. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md.
// Only the Tool Search Tool remains a server tool below.

/** Tool Search Tool (server-side, GA — the platform's PRIMARY tool-discovery primitive). Declared
 *  in tools[] so the model can search the DEFERRED tool catalog at runtime and expand a tool
 *  inline via a tool_reference block — instead of paying the schema-token cost of every tool
 *  eagerly. We use the **BM25 variant** (`tool_search_tool_bm25_20251119`):
 *
 *  Why BM25 over regex (switched 2026-05-31 — Anthropic GA + Arcade benchmark + fleet research):
 *  - **Higher accuracy at scale** — 64% retrieval vs 56% for regex (Arcade benchmark, 4000+ tools).
 *  - **Semantic discovery** — searches by topical similarity across tool name + description +
 *    arg names/descriptions. The model can fire `"send email"` and find `gmail_send` /
 *    `outlook_send` without knowing the connector prefix. Regex required exact name patterns.
 *  - **Faster** — 12s vs 13.5s avg for regex on the same benchmark.
 *  - **Bedrock parity** — both variants now ship on Bedrock as of May 2026; the prior
 *    defensive-regex rationale is obsolete.
 *
 *  The engine still adds the `advanced-tool-use-2025-11-20` beta header when defer_loading is in
 *  play (defer_loading semantics ride that header even though tool_search itself is GA), and the
 *  tool MUST NOT carry `defer_loading: true` (Anthropic 400s otherwise — the search-tool can't
 *  defer-load itself). */
export const ToolSearchTool: Tool = {
  name: 'tool_search',  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: 'Anthropic server tool — runtime tool search (BM25)', // unused (apiOverride supplies the wire shape)
  inputSchema: {},
  serverTool: true,
  // Anthropic rule: `name` must equal `type` with the dated version suffix stripped
  // (web_search → "web_search", web_fetch → "web_fetch", tool_search_tool_bm25_20251119 →
  // "tool_search_tool_bm25"). Bare 'tool_search' would 400 the request.
  apiOverride: { type: 'tool_search_tool_bm25_20251119', name: 'tool_search_tool_bm25' },
  execute: serverToolGuard,
};

// Empty — web_search/web_fetch are now in-process built-ins (see note above). The engine's
// `if (opts.serverTools) registerAll([...SERVER_TOOLS])` is therefore a no-op; left intact to avoid
// churn. ToolSearchTool is registered separately by the engine when defer_loading activates.
export const SERVER_TOOLS = [] as const;
