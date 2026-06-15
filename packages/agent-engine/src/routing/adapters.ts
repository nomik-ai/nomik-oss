// 🧭 AUTO MODEL ROUTING — per-wire reasoning-knob adapters (the LiteLLM step).
//
// Translates ONE abstract RoutingDecision into the concrete request fields each
// provider's wire actually accepts. Capability-GATED per (wire, provider, model):
// if a model has no graded reasoning knob (Haiku, open-weight Llama, …) the
// adapter returns {} — auto mode then relies on the MODEL tier alone and never
// sends a field that would 400.
//
// Wire ⊥ provider: claude.engine speaks the `anthropic` wire for BOTH Anthropic
// (native effort + adaptive thinking) and DeepSeek's Anthropic-compat endpoint
// (which strips output_config and auto-scales its own effort server-side — so we
// send nothing and let the model tier do the work). openaiCompat speaks `openai`
// (reasoning_effort). gemini speaks `gemini` (thinkingConfig.thinkingBudget).

import type { CanonicalProvider } from '../engines/providers';
import type { EffortTier, ReasoningWire, RoutingDecision } from './types';

// ── Anthropic native capability table (claude wire, provider==='anthropic') ──────
// Haiku 4.5 supports NEITHER effort NOR adaptive thinking (effort 400s on Haiku).
// Sonnet 4.6: effort low/medium/high/max, adaptive thinking. Opus 4.x: adds xhigh.
function anthropicCaps(model: string): { effort: readonly EffortTier[] | null; xhigh: boolean; adaptive: boolean } {
  const m = String(model || '').toLowerCase();
  if (m.includes('haiku')) return { effort: null, xhigh: false, adaptive: false };
  if (m.includes('opus')) return { effort: ['low', 'medium', 'high', 'max'], xhigh: true, adaptive: true };
  if (m.includes('sonnet')) return { effort: ['low', 'medium', 'high', 'max'], xhigh: false, adaptive: true };
  // Unknown claude-family / Anthropic-compat model: no native knobs (safe).
  return { effort: null, xhigh: false, adaptive: false };
}

/** Anthropic effort string for the request. `max` → `xhigh` on Opus (the
 *  recommended coding/agentic setting), else `max`/`high` per capability. */
function anthropicEffort(effort: EffortTier, caps: ReturnType<typeof anthropicCaps>): string | null {
  if (!caps.effort) return null;
  if (effort === 'max') return caps.xhigh ? 'xhigh' : 'max';
  return effort; // low | medium | high all valid on sonnet/opus
}

// ── OpenAI reasoning models (openai wire) ────────────────────────────────────────
// gpt-5* / o-series / reasoning-capable compat models take reasoning_effort.
// Open-weight chat models (llama, qwen, mistral-large, …) do not.
function isOpenAiReasoningModel(model: string): boolean {
  const m = String(model || '').toLowerCase();
  return /(^|\/)(gpt-5|o[1-9]|gpt-5\.\d|gpt-oss|deepseek-(reasoner|v4)|grok-[34]|glm-[45]|qwen-?3|sonar-reasoning)/.test(m);
}

/** OpenAI reasoning_effort: low | medium | high | xhigh. `max`→`xhigh` on the
 *  gpt-5.x family (which supports it), else `high`. */
function openAiEffort(effort: EffortTier, model: string): string {
  const m = String(model || '').toLowerCase();
  const supportsXhigh = /gpt-5\.\d|gpt-5\b|gpt-5-/.test(m);
  if (effort === 'max') return supportsXhigh ? 'xhigh' : 'high';
  return effort; // low | medium | high
}

// ── Gemini thinking budget (gemini wire) ─────────────────────────────────────────
// 0 = off, -1 = dynamic (model self-limits), positive int = token cap. A real
// gradient: trivial→small, mid→dynamic, max→large explicit budget.
function geminiBudget(effort: EffortTier): number {
  switch (effort) {
    case 'low': return 512;
    case 'medium': return 4096;
    case 'high': return -1;     // dynamic — model decides up to its ceiling
    case 'max': return 24576;
  }
}

/**
 * Concrete reasoning request fields for this turn, ready to spread into the
 * provider request body. Returns {} when nothing applies (graceful no-op).
 */
export function reasoningParamsFor(args: {
  readonly wire: ReasoningWire;
  readonly provider: CanonicalProvider;
  readonly model: string;
  readonly decision: RoutingDecision;
}): Record<string, unknown> {
  const { wire, provider, model, decision } = args;

  if (wire === 'anthropic') {
    // DeepSeek (and any non-Anthropic Anthropic-compat endpoint): the compat
    // layer strips output_config and runs its OWN effort auto-scaling server-side
    // (high for normal requests, max for agent loops). Sending Anthropic-shaped
    // thinking/effort risks a 400 — so we send nothing and let the model TIER
    // (v4-flash ↔ v4-pro) carry the decision.
    if (provider !== 'anthropic') return {};
    const caps = anthropicCaps(model);
    const out: Record<string, unknown> = {};
    const eff = anthropicEffort(decision.effort, caps);
    if (eff) out.output_config = { effort: eff };
    // `display: 'summarized'` is REQUIRED for transparency: on Opus 4.8/4.7 `display` defaults to
    // 'omitted' (thinking blocks stream with EMPTY text), so without this the agent thinks + bills
    // for it but the reasoning is invisible in the chat. Summarized streams a readable summary the
    // engine surfaces as `thinking` events → the operator sees WHY, not just a pause. Same bill
    // (you're charged for full thinking regardless of display).
    if (caps.adaptive && decision.think) out.thinking = { type: 'adaptive', display: 'summarized' };
    return out;
  }

  if (wire === 'openai') {
    if (!isOpenAiReasoningModel(model)) return {};
    return { reasoning_effort: openAiEffort(decision.effort, model) };
  }

  // gemini wire
  return { thinkingConfig: { includeThoughts: true, thinkingBudget: geminiBudget(decision.effort) } };
}
