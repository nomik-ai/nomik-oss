// 🟡 INFRASTRUCTURE — the shared DeepSeek frontier client (anthropic-compatible endpoint, forced
// tool-use for structured output). ONE raw call; each caller owns its schema + zod validation + retry.
// Used by the comprehender (Step 4 "understand the thread") and the context-namer (Step 5 "projects name
// themselves"). No key → callers fall back to structural / deterministic (honest emptiness).

export interface DeepSeekConfig { apiKey: string; baseURL: string; model: string; maxTokens: number; }

/** Build from NOMIK_ORACLE_DEEPSEEK_{KEY,BASE_URL,MODEL}; null when no key (the caller degrades). */
export function deepseekConfigFromEnv(maxTokens = 2048): DeepSeekConfig | null {
  const apiKey = process.env.NOMIK_ORACLE_DEEPSEEK_KEY;
  if (!apiKey) return null;
  return {
    apiKey,
    baseURL: (process.env.NOMIK_ORACLE_DEEPSEEK_BASE_URL || 'https://api.deepseek.com/anthropic').replace(/\/$/, ''),
    model: process.env.NOMIK_ORACLE_DEEPSEEK_MODEL || 'deepseek-v4-flash',
    maxTokens,
  };
}

/** One anthropic-compat tool call → the tool's `input` (raw, unvalidated). `tool_choice: auto` because
 *  DeepSeek's thinking mode rejects a forced choice; with a single tool + a strict system the model
 *  still calls it, and we skip any thinking block. The system prompt is prompt-CACHED across the batch. */
export async function deepseekToolCall(cfg: DeepSeekConfig, opts: { system: string; toolName: string; toolSchema: unknown; userContent: string }): Promise<unknown> {
  const res = await fetch(`${cfg.baseURL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, authorization: `Bearer ${cfg.apiKey}`, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: cfg.maxTokens,
      system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: opts.userContent }],
      tools: [{ name: opts.toolName, description: 'Record the structured result.', input_schema: opts.toolSchema }],
      tool_choice: { type: 'auto' },
    }),
  });
  if (!res.ok) throw new Error(`DeepSeek HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json() as { content?: Array<{ type: string; name?: string; input?: unknown; text?: string }> };
  const blocks = data.content ?? [];
  const tool = blocks.find((b) => b.type === 'tool_use' && b.name === opts.toolName);
  if (tool?.input) return tool.input;
  // FALLBACK — `tool_choice: auto` (DeepSeek's thinking mode rejects a forced choice), so the model
  // sometimes answers in a TEXT block instead of calling the tool. Salvage the structured object from the
  // text (the outermost {...}) rather than throwing — the caller zod-validates either way. This recovers
  // the ~half of replies that arrive as prose-wrapped JSON, no extra round-trip.
  const text = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n');
  const obj = extractJsonObject(text);
  if (obj) return obj;
  throw new Error('no tool_use block in the model reply');
}

/** Extract the first balanced top-level JSON object from free text (handles ```json fences, prose around
 *  it, and braces inside strings). Returns the parsed object, or null if none parses. */
function extractJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}
