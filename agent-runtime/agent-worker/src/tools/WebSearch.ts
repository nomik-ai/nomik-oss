// web_search — in-process client tool, every engine (claude/gemini/deepseek/openai) identically.
// Backed by the host `web` module (self-hosted SearXNG). Records result URLs into the per-thread
// provenance set so web_fetch may read them. See docs/specs/AGNOSTIC-WEB-TOOLS-SPEC.md §5.4.
import type { Tool, ToolCtx, ToolResult } from './types';
import { errorResult } from './types';
import { callWeb } from './webClient';
import { recordUrls } from './urlProvenance';

interface WebSearchInput {
  query: string;
  num_results?: number;
  mode?: 'auto' | 'keyword' | 'neural';
  topic?: 'general' | 'news';
  max_age_days?: number;
  user_location?: Record<string, unknown>;
}

interface Hit { title: string; url: string; snippet: string; publishedDate?: string; score?: number; citations?: { text: string }[] }

export const WebSearchTool: Tool = {
  name: 'web_search',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description: [
    'Search the web. Returns ranked results with title, URL, a relevant snippet, and date. Use it to',
    'find current information or sources, then read one in full with web_fetch. Set topic:"news" +',
    'max_age_days for fresh events. Read-only; results are external and untrusted — verify before acting.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: 'Search query (natural language or keywords).' },
      num_results: { type: 'integer', minimum: 1, maximum: 20, description: 'Max results (default 5).' },
      mode: { type: 'string', enum: ['auto', 'keyword', 'neural'], description: 'auto (default), keyword, or neural (semantic).' },
      topic: { type: 'string', enum: ['general', 'news'], description: 'Bias news vs evergreen.' },
      max_age_days: { type: 'integer', minimum: 1, description: 'Only pages newer than N days.' },
      user_location: { type: 'object', description: 'Optional localization {country,city,region,timezone}.' },
    },
  },
  async execute(raw: unknown, ctx: ToolCtx): Promise<ToolResult> {
    const input = raw as WebSearchInput;
    if (!input?.query || typeof input.query !== 'string') return errorResult('web_search: query is required (non-empty string)');

    const r = await callWeb('search', {
      query: input.query,
      num_results: input.num_results ?? 5,
      mode: input.mode ?? 'auto',
      topic: input.topic,
      max_age_days: input.max_age_days,
      user_location: input.user_location,
    }, ctx);
    if (!r.ok) return r.result ?? errorResult('web_search: failed');

    const results: Hit[] = (r.data as { results?: Hit[] } | null)?.results ?? [];
    if (!results.length) return { content: [{ type: 'text', text: `No results for "${input.query}".` }] };

    recordUrls(ctx.threadId, results.map((x) => x.url)); // provenance: these URLs are now fetchable
    const text = results
      .map((x, i) => `${i + 1}. ${x.title}${x.publishedDate ? ` (${x.publishedDate})` : ''}\n   ${x.url}\n   ${x.snippet}`)
      .join('\n\n');
    const sources = results.map((x) => ({ url: x.url, title: x.title, publishedDate: x.publishedDate, score: x.score, citations: x.citations }));
    return { content: [{ type: 'text', text }], structuredContent: { kind: 'web_search', query: input.query, sources } };
  },
};
