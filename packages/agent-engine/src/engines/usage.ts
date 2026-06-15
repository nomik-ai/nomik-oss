// Token-usage normalization — one place that understands EVERY engine SDK's
// `usage` shape, so the cost ledger records real token volume regardless of
// which provider produced the turn.
//
// Why this exists: the worker's emitCostEvent previously read only camelCase
// (`inputTokens`) + the bare OpenAI keys (`prompt_tokens`). The Claude engine
// yields raw Anthropic usage (snake_case `input_tokens`), so EVERY Claude turn
// logged tokensIn=0/tokensOut=0 — the ledger had correct $ but blind token
// volume, blinding M3 (cache hit ratio) and every per-token analytic.
//
// Shapes handled:
//   • Anthropic   input_tokens / output_tokens / cache_read_input_tokens /
//                 cache_creation_input_tokens (thinking folded into output)
//   • OpenAI      prompt_tokens / completion_tokens /
//                 prompt_tokens_details.cached_tokens /
//                 completion_tokens_details.reasoning_tokens
//   • Gemini      promptTokenCount / candidatesTokenCount / thoughtsTokenCount
//   • camelCase   inputTokens / outputTokens / cacheReadTokens / cacheCreationTokens

export interface NormalizedUsage {
  tokensIn: number;
  tokensOut: number;
  tokensCacheRead: number;
  tokensCacheWrite: number;
  tokensReasoning: number;
}

const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

export function extractUsageTokens(usage: any): NormalizedUsage {
  if (!usage) return { tokensIn: 0, tokensOut: 0, tokensCacheRead: 0, tokensCacheWrite: 0, tokensReasoning: 0 };
  return {
    tokensIn: int(usage.inputTokens ?? usage.promptTokenCount ?? usage.input_tokens ?? usage.prompt_tokens),
    tokensOut: int(usage.outputTokens ?? usage.candidatesTokenCount ?? usage.output_tokens ?? usage.completion_tokens),
    // Gemini exposes cached input as `cachedContentTokenCount` on usageMetadata (implicit + explicit
    // caching both surface here); OpenAI surfaces it as `prompt_tokens_details.cached_tokens`.
    tokensCacheRead: int(usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cachedContentTokenCount ?? usage.prompt_tokens_details?.cached_tokens),
    tokensCacheWrite: int(usage.cache_creation_input_tokens ?? usage.cacheCreationTokens),
    tokensReasoning: int(usage.thoughtsTokenCount ?? usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens),
  };
}

/** 🧠 REVEALED reasoning ratio (self-aware routing, docs/specs/AUTO-MODEL-ROUTING.md §2a) — the
 *  fraction (0..1) of a turn's generation the model spent thinking. The model self-scales its own
 *  thinking, so this IS its judgment of difficulty, by behavior. One formula across every provider;
 *  the only per-provider fact is whether the output count already includes the reasoning tokens:
 *    • Anthropic / OpenAI: reasoning is folded INTO output (output_tokens / completion_tokens) → true
 *      (Anthropic has no separate reasoning count → callers pass thinking-block chars/4 as an estimate).
 *    • Gemini: thoughts are reported SEPARATELY from candidate output → false.
 *  Returns 0 when there was no generation (avoids div-by-zero / first turn). */
export function reasoningRatio(reasoningTokens: number, outputTokens: number, outputIncludesReasoning: boolean): number {
  const r = Math.max(0, reasoningTokens) || 0;
  const visible = outputIncludesReasoning ? Math.max(0, (outputTokens || 0) - r) : Math.max(0, outputTokens || 0);
  const total = r + visible;
  return total > 0 ? Math.min(1, r / total) : 0;
}

/** Per-turn metric pair derived from any engine's `usage`. Same formula across engines so
 *  the operator-facing `cacheHitRate` is comparable across the 5-engine fleet (per
 *  [[feedback-engine-iso-perimeter]]). cacheHitRate semantic: of all cache-touched tokens
 *  (read + write/create), the fraction that were reads — so a steady-state session with
 *  warm cache approaches 1.0; a cold first turn that just wrote the cache reports 0;
 *  no cache support reports 0. */
export function turnMetricsFromUsage(usage: any): { contextTokens: number; cacheHitRate: number } {
  const u = extractUsageTokens(usage);
  const contextTokens = u.tokensIn + u.tokensCacheRead + u.tokensCacheWrite + u.tokensOut;
  const cacheTouch = u.tokensCacheRead + u.tokensCacheWrite;
  const cacheHitRate = cacheTouch > 0 ? Math.round((u.tokensCacheRead / cacheTouch) * 1000) / 1000 : 0;
  return { contextTokens, cacheHitRate };
}
