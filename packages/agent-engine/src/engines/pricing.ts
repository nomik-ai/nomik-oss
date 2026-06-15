// Per-model USD pricing for the cost ledger (AGENT-MULTI-SDK-ENGINE-DESIGN.md pillar 5). The raw
// @anthropic-ai/sdk + raw openai SDK do NOT return a `total_cost_usd` (unlike the retired agent-sdk
// wrapper), so EVERY in-process engine — claude and the oracle lane that runs through it — computes USD from this table
// via usdFrom(). That makes this table load-bearing for Claude $ too: a stale/missing model id here
// means a wrong (or zero) cost row, so keep the live model ids current against
// docs/specs/AGENT-RUNTIME/AGENT-RUNTIME-REFERENCE.md §6.6.
//
// $ per 1M tokens [input, output]. Anthropic prompt-caching is now folded directly into the
// per-turn USD: cache_read ~= 0.1x input, cache_creation ~= 1.25x input (Anthropic public pricing).
// Tune as prices move; env-overridable per model via AGENT_PRICE_<MODEL_UPPER_SNAKE>="in,out".
//
// MIRRORED CONSTANTS — if you change the 0.1x cache_read or 1.25x cache_creation discount
// below, also update CACHE_READ_DISCOUNT / CACHE_CREATION_PREMIUM in
// qa/agents-training/bin/train.mjs (cost projection mirrors usdFrom's cache math).

const TABLE = {
  // Anthropic. Prefix-match handles dated snapshots (claude-sonnet-4-6-20260115 → claude-sonnet-4-6).
  'claude-opus-4-8': [5, 25],   // current Opus; matches the 4.x opus line. Also covers the [1m] + dated variants via prefix-match.
  'claude-opus-4-7': [5, 25],
  'claude-opus-4-6': [5, 25],
  'claude-opus-4-5': [5, 25],
  'claude-sonnet-4-6': [3, 15], // TODO: verify against anthropic.com/pricing
  'claude-sonnet-4-5': [3, 15],
  'claude-haiku-4-5': [1, 5], // TODO: verify against anthropic.com/pricing
  'claude-haiku-4-5-20251001': [1, 5], // TODO: verify against anthropic.com/pricing
  // Google Gemini (3.1 Pro ≤200K $2/$12; 3.5 Flash $0.30/$1.20).
  'gemini-3.1-pro': [2, 12],
  'gemini-3.5-flash': [0.3, 1.2],
  'gemini-3-pro': [2, 12],
  'gemini-3-flash': [0.3, 1.2],
  'gemini-2.5-pro': [1.25, 10],
  'gemini-2.5-flash': [0.3, 1.2],
  // OpenAI / Codex (verified May 2026).
  'gpt-5.5-pro': [30, 180],
  'gpt-5.5': [5, 30],
  'gpt-5.3-codex': [1.75, 14],
  'gpt-5-codex': [1.25, 10],
  // open / BYOK OpenAI-compatible (DeepSeek V4-Pro permanent 75%-off; Kimi/Qwen/GLM list).
  // deepseek-v4-flash also reachable via Anthropic-format compat endpoint when
  // NOMIK_ORACLE_PROVIDER=deepseek — DeepSeek auto-maps claude-haiku*/sonnet* → v4-flash
  // server-side, so a Oracle session that thinks it's on haiku actually bills as v4-flash.
  'deepseek-v4-flash': [0.14, 0.28], // verified 2026-05-31 (live probe, computed cost matched expected within rounding)
  'deepseek-v4-pro': [0.435, 0.87],
  'deepseek-v4': [0.435, 0.87],
  'kimi-k2.6': [0.95, 4],
  'qwen-3.6-plus': [0.325, 1.95],
  'glm-5.1': [0.98, 3.08],
  // LLM-INTEGRATION-UNIFIED top-20 presets — keys lowercase (rateFor lowercases
  // the model before lookup). Best-effort 2026 list prices [in, out] / 1M tok;
  // env-overridable via AGENT_PRICE_<MODEL>. Unknown ids cost 0 (no budget
  // inflation), so alternates not listed here under-report rather than break.
  // Groq / Cerebras / Together / Fireworks / DeepInfra (open-weight hosts)
  'llama-3.3-70b-versatile': [0.59, 0.79],
  'llama-3.1-8b-instant': [0.05, 0.08],
  'openai/gpt-oss-120b': [0.15, 0.6],
  'llama-3.3-70b': [0.85, 1.2],
  'qwen-3-235b-a22b': [0.6, 1.2],
  'meta-llama/llama-3.3-70b-instruct-turbo': [0.88, 0.88],
  'meta-llama/llama-3.3-70b-instruct': [0.23, 0.4],
  'deepseek-ai/deepseek-v3': [1.25, 1.25],
  'qwen/qwen2.5-72b-instruct-turbo': [1.2, 1.2],
  'qwen/qwen2.5-72b-instruct': [0.13, 0.4],
  'accounts/fireworks/models/llama-v3p3-70b-instruct': [0.9, 0.9],
  'accounts/fireworks/models/deepseek-v3': [0.9, 0.9],
  // Mistral
  'mistral-large-latest': [2, 6],
  'mistral-small-latest': [0.2, 0.6],
  'codestral-latest': [0.3, 0.9],
  // xAI (Grok)
  'grok-4': [3, 15],
  'grok-4-fast': [0.2, 0.5],
  'grok-3-mini': [0.3, 0.5],
  // Moonshot (Kimi) / Z.AI (GLM) / Qwen alternates
  'moonshot-v1-128k': [2, 5],
  'glm-4.6': [0.6, 2.2],
  'qwen-3.6-turbo': [0.3, 0.6],
  'qwen-3.6-max': [1.6, 6.4],
  // Perplexity (search-grounded Sonar)
  'sonar-pro': [3, 15],
  'sonar': [1, 1],
  'sonar-reasoning-pro': [2, 8],
  // OpenRouter default lane (prefixed ids don't prefix-match the bare keys;
  // meta-llama/llama-3.3-70b-instruct is already keyed above)
  'openai/gpt-5.5': [5, 30],
  'anthropic/claude-sonnet-4-6': [3, 15],
};

function rateFor(model) {
  // Lowercase so DeepSeek's compat endpoint, which can return PascalCase model
  // ids ('DeepSeek-V4-Flash'), still hits the lowercase TABLE keys.
  model = String(model || '').toLowerCase();
  const envKey = `AGENT_PRICE_${model.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (process.env[envKey]) {
    const [i, o] = process.env[envKey].split(',').map(Number);
    if (Number.isFinite(i) && Number.isFinite(o)) return [i, o];
  }
  if (TABLE[model]) return TABLE[model];
  // Prefix-match for dated snapshots: 'claude-sonnet-4-5-20250929' → 'claude-sonnet-4-5'.
  // Longest matching key wins (so opus-4-5 doesn't shadow a future opus-4-5-mini, etc.).
  const hit = Object.keys(TABLE)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return hit ? TABLE[hit] : null;
}

/** Compute this turn's USD from a usage record. Accepts the common token-count fields across SDKs.
 *  Returns 0 when the model is unknown (so a missing price never inflates the budget). */
export function usdFrom(usage, model) {
  const r = rateFor(model);
  if (!r || !usage) return 0;
  const inTok = usage.inputTokens ?? usage.promptTokenCount ?? usage.prompt_tokens ?? 0;
  const outTok = usage.outputTokens ?? usage.candidatesTokenCount ?? usage.completion_tokens ?? 0;
  const thoughtTok = usage.thoughtsTokenCount ?? usage.reasoning_tokens ?? 0;
  // Anthropic prompt-caching: cache tokens are SEPARATE from input_tokens on the Usage shape
  // (unlike OpenAI/Gemini where cached tokens are a subset of prompt_tokens). Read the Anthropic
  // field shapes ONLY — otherwise we'd double-count for OpenAI/Gemini, which still pass their
  // full prompt_tokens / promptTokenCount above. cache_creation = 1.25x input, cache_read = 0.1x input.
  const cacheReadTok = usage.cacheReadInputTokens ?? usage.cache_read_input_tokens ?? 0;
  const cacheCreationTok = usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0;
  return (
    inTok * r[0] +
    cacheCreationTok * r[0] * 1.25 +
    cacheReadTok * r[0] * 0.1 +
    (outTok + thoughtTok) * r[1]
  ) / 1_000_000;
}
