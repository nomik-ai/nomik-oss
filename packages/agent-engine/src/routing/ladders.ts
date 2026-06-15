// 🧭 AUTO MODEL ROUTING — per-provider model ladders.
//
// Maps the abstract ModelTier (fast/balanced/deep) to a concrete model id for
// each provider, anchored on the provider the agent is actually bound to (its
// AGENT_MODEL anchors the lane; see resolveFleetLlmChannel). Auto mode scales
// WITHIN this lane — it never crosses providers (that would change the API key,
// baseURL, and cost posture), so DeepSeek stays DeepSeek and only the rung moves.
//
// Curated ladders cover the first-class providers. Any provider WITHOUT a curated
// ladder (open-weight aggregators, custom endpoints) degrades to a degenerate
// ladder where every tier is the bound model — so auto mode still runs the effort
// dimension where supported but never switches to a model that may not exist on
// that endpoint. This is the "compatible with all providers" guarantee.

import { detectProvider, type CanonicalProvider } from '../engines/providers';
import type { ModelTier } from './types';

type TierMap = Readonly<Record<ModelTier, string>>;

// First-class ladders. Keyed bare; the engine resolves dated/[1m] variants to
// these via the same prefix-match the pricing table uses. DeepSeek's fast and
// balanced are both v4-flash — DeepSeek auto-scales its OWN reasoning effort
// server-side (high for normal, max for agent loops), so the effort dimension is
// carried by the provider; only `deep` reaches for the pricier v4-pro.
const LADDERS: Partial<Record<CanonicalProvider, TierMap>> = {
  anthropic: { fast: 'claude-haiku-4-5', balanced: 'claude-sonnet-4-6', deep: 'claude-opus-4-8' },
  deepseek:  { fast: 'deepseek-v4-flash', balanced: 'deepseek-v4-flash', deep: 'deepseek-v4-pro' },
  openai:    { fast: 'gpt-5-codex',       balanced: 'gpt-5.5',           deep: 'gpt-5.5-pro' },
  'azure-openai': { fast: 'gpt-5.5',      balanced: 'gpt-5.5',           deep: 'gpt-5.5-pro' },
  google:    { fast: 'gemini-3.5-flash',  balanced: 'gemini-3.1-pro',    deep: 'gemini-3.1-pro' },
  'google-vertex': { fast: 'gemini-3.5-flash', balanced: 'gemini-3.1-pro', deep: 'gemini-3.1-pro' },
  xai:       { fast: 'grok-4-fast',       balanced: 'grok-4',            deep: 'grok-4' },
};

const TIER_RANK: Record<ModelTier, number> = { fast: 0, balanced: 1, deep: 2 };

export function rankOf(tier: ModelTier): number {
  return TIER_RANK[tier];
}

export function providerFor(baseURL: string | undefined | null, fallback: CanonicalProvider): CanonicalProvider {
  const p = detectProvider(baseURL ?? undefined);
  // An empty baseURL on a native lane (Anthropic/Gemini direct) detects as
  // 'other'/'self-hosted' — fall back to the engine's native provider so the
  // adapter still applies the right knobs.
  return p === 'other' || p === 'self-hosted' ? fallback : p;
}

/** The tier ladder for a provider, anchored on the bound model. Providers without
 *  a curated ladder collapse to {anchor, anchor, anchor} — model never switches. */
export function ladderFor(provider: CanonicalProvider, anchorModel: string): TierMap {
  const curated = LADDERS[provider];
  if (curated) return curated;
  return { fast: anchorModel, balanced: anchorModel, deep: anchorModel };
}

/** Reverse lookup: which tier the anchor model sits at (prefix-match for dated /
 *  [1m] variants). Used to seed the router's starting rung. undefined ⇒ unknown. */
export function tierOf(provider: CanonicalProvider, model: string): ModelTier | undefined {
  const ladder = LADDERS[provider];
  if (!ladder) return undefined;
  const m = String(model || '').toLowerCase();
  // Exact, then longest-prefix (deepseek-v4-flash before deepseek-v4).
  const entries = (Object.entries(ladder) as Array<[ModelTier, string]>)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [tier, id] of entries) {
    if (m === id || m.startsWith(id)) return tier;
  }
  return undefined;
}

/** True when the provider has a real multi-rung ladder (model switching is
 *  meaningful). False ⇒ auto mode only modulates effort, never the model. */
export function hasLadder(provider: CanonicalProvider): boolean {
  return Boolean(LADDERS[provider]);
}
