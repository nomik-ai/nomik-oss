// Engine-blind context compaction — D-HEAL-13, AGENT-RESILIENCE-AND-SELF-HEALING.md §5 (P6).
//
// Strategy: OBSERVATION MASKING. Agent trajectories are observation-heavy (Read/Grep/Bash dumps), and
// "The Complexity Trap" (NeurIPS 2025) showed eliding old tool-result BODIES matches LLM-summarization
// quality at a fraction of the cost — while keeping the action/reasoning history intact. We elide the
// bodies of all but the most-recent K tool results, replacing each with a short placeholder (the call
// record stays, so the model knows it happened and can re-fetch if needed).
//
// In-house for ALL engines (no provider-native path): Anthropic compaction is Opus-only (fleet is
// Sonnet) and tool-result clearing invalidates our 1h/5m prompt cache. So we own one path and trigger
// it ONLY near the limit (~0.85) — a cheap context trim that costs a 90%-off cache hit is a net loss.
// Only the message SHAPE is provider-specific (per-engine ObservationMasker), per the iso-perimeter rule.

export const COMPACT_TRIGGER_PCT = 0.85; // fraction of the context window before we mask observations
export const KEEP_RECENT_OBSERVATIONS = 6; // most-recent tool results left full

export interface MaskResult<TMsg> {
  readonly messages: TMsg[];
  readonly maskedCount: number; // tool-result bodies elided this pass
  readonly maskedChars: number; // chars removed (≈ ×0.25 tokens)
}

export interface ObservationMasker<TMsg> {
  mask(messages: TMsg[], keepRecent: number): MaskResult<TMsg>;
}

const MASK_PREFIX = '[earlier tool result elided to save context';
function maskText(chars: number): string {
  return `${MASK_PREFIX} — was ~${Math.round(chars / 4)} tokens. Re-run the tool if you need it again.]`;
}
function isMasked(s: unknown): boolean {
  return typeof s === 'string' && s.startsWith(MASK_PREFIX);
}

/** Context window (input tokens) by model substring — drives the compaction trigger across engines.
 *  Conservative defaults so we never UNDER-estimate utilization (and over-compact rather than overflow).
 *
 *  MIRRORED in services/runtime-api/src/domain/messaging/modelContextWindow.ts (operator
 *  "free space" view). If you change one, change the other. First-match substring; put
 *  more-specific needles first (e.g. 'sonnet-4-6' before 'sonnet'; 'grok-4' before 'grok'). */
const WINDOWS: ReadonlyArray<readonly [string, number]> = [
  // Anthropic
  ['haiku', 200_000],
  ['sonnet-4-6', 1_000_000],
  ['sonnet', 200_000],
  ['opus', 1_000_000],
  // Google
  ['gemini', 1_000_000],
  // OpenAI
  ['gpt-5', 400_000],
  ['gpt-4', 128_000],
  ['o3', 200_000],
  ['o4', 200_000],
  ['codex', 400_000],
  // DeepSeek — v4-flash is a 1.048M-context model (measured: provider rejects at 1048565 tokens);
  // it MUST precede the generic 'deepseek-v4' needle (first-match wins). The others stay 128K.
  ['deepseek-v4-flash', 1_000_000],
  ['deepseek-v4', 128_000],
  ['deepseek-r1', 128_000],
  ['deepseek-v3', 128_000],
  ['deepseek', 128_000],
  // Moonshot Kimi
  ['kimi', 200_000],
  // xAI
  ['grok-4', 256_000],
  ['grok', 128_000],
  // Mistral
  ['codestral', 32_000],
  ['mixtral', 64_000],
  ['mistral-large', 128_000],
  ['mistral', 32_000],
  // Alibaba Qwen
  ['qwen', 128_000],
  // Meta Llama
  ['llama-3', 128_000],
  ['llama', 8_000],
  // Cohere
  ['command-r', 128_000],
  // Zhipu GLM
  ['glm-4', 128_000],
  // Microsoft Phi
  ['phi-3', 128_000],
  // Google Gemma
  ['gemma', 8_000],
];
export function windowForModel(model: string): number {
  const m = (model || '').toLowerCase();
  for (const [needle, win] of WINDOWS) if (m.includes(needle)) return win;
  return 128_000;
}

/** Decide + apply compaction. Returns the (possibly masked) messages + whether anything changed.
 *  No-op below the trigger or when there's nothing old enough to mask (preserves the prompt cache). */
export function maybeCompact<TMsg>(
  messages: TMsg[],
  opts: { inputTokens: number; windowTokens: number; masker: ObservationMasker<TMsg>; keepRecent?: number },
): { messages: TMsg[]; compacted: boolean; maskedCount: number; preTokens: number; postTokens: number } {
  const preTokens = opts.inputTokens;
  if (opts.windowTokens <= 0 || preTokens / opts.windowTokens < COMPACT_TRIGGER_PCT) {
    return { messages, compacted: false, maskedCount: 0, preTokens, postTokens: preTokens };
  }
  const r = opts.masker.mask(messages, opts.keepRecent ?? KEEP_RECENT_OBSERVATIONS);
  if (r.maskedCount === 0) {
    return { messages, compacted: false, maskedCount: 0, preTokens, postTokens: preTokens };
  }
  const postTokens = Math.max(0, preTokens - Math.round(r.maskedChars / 4));
  return { messages: r.messages, compacted: true, maskedCount: r.maskedCount, preTokens, postTokens };
}

// ── Anthropic masker — tool_result blocks inside user messages ──────────────────────────────────
import type Anthropic from '@anthropic-ai/sdk';
import type { GeminiContent } from '../engines/gemini.engine';
import type OpenAI from 'openai';

function textLenAnthropic(content: Anthropic.ToolResultBlockParam['content']): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + ('text' in b ? String((b as { text?: string }).text ?? '').length : 0), 0);
  return 0;
}

export const anthropicMasker: ObservationMasker<Anthropic.MessageParam> = {
  mask(messages, keepRecent) {
    const positions: Array<{ mi: number; bi: number }> = [];
    messages.forEach((m, mi) => {
      if (m.role === 'user' && Array.isArray(m.content)) {
        m.content.forEach((b, bi) => { if ((b as { type?: string }).type === 'tool_result') positions.push({ mi, bi }); });
      }
    });
    if (positions.length <= keepRecent) return { messages, maskedCount: 0, maskedChars: 0 };
    const toMask = positions.slice(0, positions.length - keepRecent);
    const out = messages.map((m) => (Array.isArray(m.content) ? { ...m, content: [...m.content] } : m));
    let maskedCount = 0, maskedChars = 0;
    for (const { mi, bi } of toMask) {
      const blk = (out[mi].content as Anthropic.ContentBlockParam[])[bi] as Anthropic.ToolResultBlockParam;
      if (isMasked(blk.content)) continue;
      const chars = textLenAnthropic(blk.content);
      maskedChars += chars; maskedCount += 1;
      (out[mi].content as Anthropic.ContentBlockParam[])[bi] = { ...blk, content: maskText(chars) };
    }
    return { messages: out, maskedCount, maskedChars };
  },
};

// ── OpenAI / Codex masker — role:'tool' messages ────────────────────────────────────────────────
function textLenOpenAI(content: OpenAI.Chat.ChatCompletionToolMessageParam['content']): number {
  if (typeof content === 'string') return content.length;
  if (Array.isArray(content)) return content.reduce((n, b) => n + String((b as { text?: string }).text ?? '').length, 0);
  return 0;
}

export const openaiMasker: ObservationMasker<OpenAI.Chat.ChatCompletionMessageParam> = {
  mask(messages, keepRecent) {
    const idxs = messages.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
    if (idxs.length <= keepRecent) return { messages, maskedCount: 0, maskedChars: 0 };
    const toMask = new Set(idxs.slice(0, idxs.length - keepRecent));
    const out = [...messages];
    let maskedCount = 0, maskedChars = 0;
    for (const i of toMask) {
      const m = out[i] as OpenAI.Chat.ChatCompletionToolMessageParam;
      if (isMasked(m.content)) continue;
      const chars = textLenOpenAI(m.content);
      maskedChars += chars; maskedCount += 1;
      out[i] = { ...m, content: maskText(chars) };
    }
    return { messages: out, maskedCount, maskedChars };
  },
};

// ── Gemini masker — functionResponse parts inside user contents ─────────────────────────────────
export const geminiMasker: ObservationMasker<GeminiContent> = {
  mask(messages, keepRecent) {
    const positions: Array<{ mi: number; pi: number }> = [];
    messages.forEach((c, mi) => (c.parts ?? []).forEach((p, pi) => { if (p.functionResponse) positions.push({ mi, pi }); }));
    if (positions.length <= keepRecent) return { messages, maskedCount: 0, maskedChars: 0 };
    const toMask = positions.slice(0, positions.length - keepRecent);
    const out = messages.map((c) => ({ ...c, parts: [...(c.parts ?? [])] }));
    let maskedCount = 0, maskedChars = 0;
    for (const { mi, pi } of toMask) {
      const part = out[mi].parts[pi];
      const fr = part.functionResponse!;
      const resp = (fr.response ?? {}) as { result?: unknown; error?: unknown };
      const cur = String(resp.result ?? resp.error ?? '');
      if (isMasked(cur)) continue;
      maskedChars += cur.length; maskedCount += 1;
      out[mi].parts[pi] = { ...part, functionResponse: { ...fr, response: { result: maskText(cur.length) } } };
    }
    return { messages: out, maskedCount, maskedChars };
  },
};
