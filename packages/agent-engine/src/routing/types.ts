// 🧭 AUTO MODEL ROUTING — shared types (docs/specs/AUTO-MODEL-ROUTING.md).
//
// "Auto mode" lets an agent scale model + reasoning depth PER TURN instead of
// being pinned to one model for the session's whole life — the GPT-5 router /
// Claude Code `opusplan` / RouteLLM pattern, made PROVIDER-AGNOSTIC.
//
// The design is the LiteLLM normalization: the router emits ONE abstract
// `RoutingDecision` (a model tier + an effort tier + a think flag) from
// provider-blind signals; a per-WIRE adapter (adapters.ts) maps that decision to
// the concrete reasoning knobs each provider actually accepts
// (Anthropic output_config.effort + adaptive thinking · OpenAI reasoning_effort ·
// Gemini thinkingConfig.thinkingBudget · DeepSeek server-side auto-effort + model
// tier). Anything we don't have a curated ladder/knob for DEGRADES GRACEFULLY:
// the model stays put and the effort knob is simply omitted — never a 400.

/** Capability rung. `fast` = cheapest/quickest; `deep` = the heaviest model. */
export type ModelTier = 'fast' | 'balanced' | 'deep';

/** Normalized reasoning effort. Per-provider adapters map these onto the
 *  provider's own scale (e.g. Anthropic adds `xhigh` for Opus; DeepSeek folds
 *  low/medium→high server-side). `low` also means "skip extended thinking". */
export type EffortTier = 'low' | 'medium' | 'high' | 'max';

/** The request wire-format an engine speaks — selects which adapter runs. One
 *  engine can ride many providers (claude.engine → Anthropic AND DeepSeek-compat),
 *  so the engine declares its wire and the adapter branches on `provider`. */
export type ReasoningWire = 'anthropic' | 'openai' | 'gemini';

/** Per-turn, provider-blind inputs to the router. Every field is something the
 *  engine already has in scope on the hot path (zero extra computation). */
export interface RouteSignals {
  /** 0 = first user turn of the session (no history signals yet). */
  readonly turnIndex: number;
  /** Length of the user turn text (proxy for task size). */
  readonly inputChars: number;
  /** Fenced code block or a strong code marker in the user turn. */
  readonly hasCode: boolean;
  /** User explicitly asked for depth ("think hard", "deeply", "step by step", …). */
  readonly explicitHigh: boolean;
  /** User explicitly asked for speed/brevity ("quick", "tl;dr", "just", …). */
  readonly explicitLow: boolean;
  /** Multi-step ORCHESTRATION intent — hire/stand-up a team, orchestrate, kick off a
   *  project/initiative. A short ask but high-altitude work (decompose → route → propose →
   *  track) that benefits from extended thinking. A moderate score bump (not a deep-tier floor).
   *  COLD-START PRIOR only: a turn-0 guess. From turn 1 on, `priorReasoningRatio` (what the model
   *  ACTUALLY thought) overrides it — orchestration that really is hard reveals itself by behavior. */
  readonly orchestration: boolean;
  /** 🧠 REVEALED reasoning effort — the fraction (0..1) of the PRIOR turn's generation the model
   *  spent on thinking (Anthropic thinking-block size · OpenAI reasoning_tokens · Gemini thoughts).
   *  A model with adaptive thinking self-scales how hard it thinks, so this IS the model rating its
   *  own difficulty — by behavior, not a text proxy. The PRIMARY non-explicit signal: it's what makes
   *  routing self-aware rather than static. The router smooths it (EWMA) so a single noisy turn
   *  doesn't swing the rung; sustained heavy thinking holds the rung up, a model that stops thinking
   *  lets it fall. 0 on turn 0 (no behavioral history yet) ⇒ cold-start priors carry that turn. */
  readonly priorReasoningRatio: number;
  /** Tool-loop iterations on the PRIOR turn (agentic complexity proxy). */
  readonly priorToolDepth: number;
  /** Prior-turn context utilization, 0..1 (long context ⇒ harder). */
  readonly contextPct: number;
  /** Prior turn hit max_tokens / triggered the continue/escalate self-heal. */
  readonly recentTruncation: boolean;
  /** Prior-turn tool failures (is_error results). */
  readonly recentToolErrors: number;
  /** Prior-turn transient provider retries. */
  readonly recentRetries: number;
}

/** The router's output for one turn. `model` is already resolved from the tier
 *  against the bound provider's ladder; the engine sets it as the request model. */
export interface RoutingDecision {
  readonly tier: ModelTier;
  readonly model: string;
  readonly effort: EffortTier;
  /** Enable extended/adaptive thinking this turn (false on trivial low-effort turns). */
  readonly think: boolean;
  /** Short telemetry string explaining the decision (logged + on the cost row). */
  readonly reason: string;
  /** True when a micro-classifier (L2) contributed to this decision. */
  readonly classifier?: boolean;
}
