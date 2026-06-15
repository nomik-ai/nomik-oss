// 🟢 LLM PROVIDER CATALOG — the single backend source of truth.
//
// One descriptor per LLM provider. Everything the backend needs to KNOW about a
// provider (its connector kind, auth modes, which agent ENGINE drives it, the
// fixed compat baseURL, and the model menu) lives here — so adding a provider is
// ONE descriptor row, not edits scattered across the connector file + the
// CONNECTOR_KINDS union + the registry + the per-agent runtime map.
//
// Why here (not @nomik/platform / @nomik/widgets): the connectors module already
// owns connector truth, and the backend deliberately does NOT take a dep on
// @nomik/widgets (widgets stays frontend-facing). runtime-api needs none of this
// at session time — it routes purely off what the binding stored in the vault
// ({apiKey, baseURL, model, engine}). So this descriptor is a workspaces-api +
// (mirrored) frontend concern; a cross-package drift test keeps the FE copy
// (@nomik/widgets/connectors/llmProviders) and the persona_update PROVIDER_RUNTIME
// honest against this one. See docs/specs/LLM-INTEGRATION-UNIFIED.md.
//
// `engine` is the AGENT_ENGINE value the worker selects (agent-worker ENGINES
// map): 'claude' + 'gemini' are native; 'codex'/'openai'/'openaiCompat' are all
// the openaiCompat factory (codex/openaiCompat = priced cloud; openai = local,
// cost 0). DeepSeek + any Anthropic-compatible endpoint ride 'claude' via a
// baseURL override (the Anthropic SDK honors opts.baseURL — claude.engine.ts).

import type { AuthMethod, Connector, ConnectorActionDefinition } from '../types';

/** The worker engine that drives a provider (the AGENT_ENGINE value). */
export type LlmEngine = 'claude' | 'codex' | 'gemini' | 'openai' | 'openaiCompat';

export interface LlmModelOption {
  /** Wire model id (what AGENT_MODEL is set to). */
  readonly id: string;
  /** Human label for the picker. */
  readonly label: string;
  /** Exactly one model per provider is the default (the per-agent-switch lane). */
  readonly default?: boolean;
  /** false ⇒ the UI warns "no tool calling". Default true. */
  readonly toolUse?: boolean;
}

export interface LlmProviderDescriptor {
  /** Connector kind — must also appear in CONNECTOR_KINDS + the DB CHECK
   *  (guarded by llm-descriptor-consistency-test). */
  readonly kind: string;
  readonly displayName: string;
  /** Which worker engine runs this provider. */
  readonly engine: LlmEngine;
  /** Fixed compat endpoint stored into the vault on connect and injected at
   *  session time. '' ⇒ the SDK default host (anthropic/google direct) OR a
   *  user-supplied URL (custom). */
  readonly baseURL: string;
  readonly authModes: readonly AuthMethod[];
  /** Model menu; the default:true entry is the per-agent-switch lane model. */
  readonly models: readonly LlmModelOption[];
  /** Webhook event classes emitted (operational thresholds). LLM providers emit
   *  'threshold' for quota/rate-limit events. */
  readonly emits: readonly Connector['emits'][number][];
  /** Connect-form fields the operator may edit. Presets fix everything (omit);
   *  'custom_llm' exposes engine+baseURL+model. */
  readonly editable?: readonly ('baseURL' | 'model' | 'engine')[];
}

// ── The catalog ───────────────────────────────────────────────────────────────
// P0 ships the current 4 providers, reproducing today's connectors AND the
// per-agent PROVIDER_RUNTIME (engine, model) mappings exactly:
//   anthropic → (claude,  claude-sonnet-4-6)
//   deepseek  → (claude,  deepseek-v4-flash)   via api.deepseek.com/anthropic
//   openai    → (codex,   gpt-5-codex)
//   google    → (gemini,  gemini-2.5-flash)
// New providers (top-20 + custom_llm) are added in P1/P2 as further rows.
export const LLM_PROVIDERS: readonly LlmProviderDescriptor[] = Object.freeze([
  {
    kind: 'anthropic',
    displayName: 'Anthropic Claude',
    engine: 'claude',
    baseURL: '',
    // api_key = sk-ant-… paste; wif = RFC 7523 jwt-bearer federation. No
    // 'subscription' mode (ToS guardrail — see anthropic ToS Feb 2026).
    authModes: ['api_key', 'wif'],
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', default: true },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 — fastest / cheapest' },
    ],
    emits: ['threshold'],
  },
  {
    // DeepSeek's Anthropic-compatible endpoint → rides the claude engine via a
    // baseURL override (no new engine). api_key only; baseURL fixed (users never
    // type it).
    kind: 'deepseek',
    displayName: 'DeepSeek',
    engine: 'claude',
    baseURL: 'https://api.deepseek.com/anthropic',
    authModes: ['api_key'],
    models: [
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', default: true },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'openai',
    displayName: 'OpenAI',
    // 'codex' = the priced openaiCompat lane against api.openai.com. (The
    // separate 'openai' engine name is the local/self-hosted, cost-0 lane.)
    engine: 'codex',
    baseURL: 'https://api.openai.com/v1',
    authModes: ['api_key', 'wif_admin_minted'],
    models: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', default: true },
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.5-pro', label: 'GPT-5.5 Pro' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'google',
    displayName: 'Google Gemini',
    engine: 'gemini',
    baseURL: '',
    authModes: ['api_key', 'vertex_wif'],
    models: [
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', default: true },
      { id: 'gemini-3.1-pro', label: 'Gemini 3.1 Pro' },
      { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
    ],
    emits: ['threshold'],
  },

  // ── Aggregators / open-weight cloud (engine 'codex' = priced openaiCompat,
  //    routed via the per-binding baseURL). api_key only. ─────────────────────
  {
    kind: 'openrouter', displayName: 'OpenRouter', engine: 'codex',
    baseURL: 'https://openrouter.ai/api/v1', authModes: ['api_key'],
    models: [
      { id: 'openai/gpt-5.5', label: 'GPT-5.5 (via OpenRouter)', default: true },
      { id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (via OpenRouter)' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'groq', displayName: 'Groq', engine: 'codex',
    baseURL: 'https://api.groq.com/openai/v1', authModes: ['api_key'],
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', default: true },
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B' },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'cerebras', displayName: 'Cerebras', engine: 'codex',
    baseURL: 'https://api.cerebras.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', default: true },
      { id: 'qwen-3-235b-a22b', label: 'Qwen 3 235B' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'together', displayName: 'Together AI', engine: 'codex',
    baseURL: 'https://api.together.xyz/v1', authModes: ['api_key'],
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo', default: true },
      { id: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek V3' },
      { id: 'Qwen/Qwen2.5-72B-Instruct-Turbo', label: 'Qwen 2.5 72B Turbo' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'fireworks', displayName: 'Fireworks AI', engine: 'codex',
    baseURL: 'https://api.fireworks.ai/inference/v1', authModes: ['api_key'],
    models: [
      { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', label: 'Llama 3.3 70B', default: true },
      { id: 'accounts/fireworks/models/deepseek-v3', label: 'DeepSeek V3' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'deepinfra', displayName: 'DeepInfra', engine: 'codex',
    baseURL: 'https://api.deepinfra.com/v1/openai', authModes: ['api_key'],
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', default: true },
      { id: 'Qwen/Qwen2.5-72B-Instruct', label: 'Qwen 2.5 72B' },
    ],
    emits: ['threshold'],
  },

  // ── Frontier challengers / open-weight labs (engine 'codex'). ───────────────
  {
    kind: 'mistral', displayName: 'Mistral AI', engine: 'codex',
    baseURL: 'https://api.mistral.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'mistral-large-latest', label: 'Mistral Large', default: true },
      { id: 'mistral-small-latest', label: 'Mistral Small' },
      { id: 'codestral-latest', label: 'Codestral' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'xai', displayName: 'xAI (Grok)', engine: 'codex',
    baseURL: 'https://api.x.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'grok-4', label: 'Grok 4', default: true },
      { id: 'grok-4-fast', label: 'Grok 4 Fast' },
      { id: 'grok-3-mini', label: 'Grok 3 Mini' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'moonshot', displayName: 'Moonshot (Kimi)', engine: 'codex',
    baseURL: 'https://api.moonshot.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'kimi-k2.6', label: 'Kimi K2.6', default: true },
      { id: 'moonshot-v1-128k', label: 'Moonshot v1 128k' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'zai', displayName: 'Z.AI (GLM)', engine: 'codex',
    baseURL: 'https://api.z.ai/api/paas/v4', authModes: ['api_key'],
    models: [
      { id: 'glm-5.1', label: 'GLM 5.1', default: true },
      { id: 'glm-4.6', label: 'GLM 4.6' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'qwen', displayName: 'Qwen', engine: 'codex',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', authModes: ['api_key'],
    models: [
      { id: 'qwen-3.6-plus', label: 'Qwen 3.6 Plus', default: true },
      { id: 'qwen-3.6-turbo', label: 'Qwen 3.6 Turbo' },
      { id: 'qwen-3.6-max', label: 'Qwen 3.6 Max' },
    ],
    emits: ['threshold'],
  },
  {
    kind: 'perplexity', displayName: 'Perplexity', engine: 'codex',
    baseURL: 'https://api.perplexity.ai', authModes: ['api_key'],
    models: [
      { id: 'sonar-pro', label: 'Sonar Pro', default: true },
      { id: 'sonar', label: 'Sonar' },
      { id: 'sonar-reasoning-pro', label: 'Sonar Reasoning Pro' },
    ],
    emits: ['threshold'],
  },

  // ── Enterprise / self-hosted / custom (editable baseURL). ──────────────────
  {
    // Azure-hosted OpenAI — per-resource endpoint, so baseURL is operator-set.
    kind: 'azure_openai', displayName: 'Azure OpenAI', engine: 'codex',
    baseURL: '', authModes: ['api_key'],
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5', default: true },
      { id: 'gpt-5.5-pro', label: 'GPT-5.5 Pro' },
    ],
    emits: ['threshold'],
    editable: ['baseURL', 'model'],
  },
  {
    // BYO OpenAI-compatible server (Ollama / vLLM / LM Studio). 'openai' engine
    // = local lane (cost 0). Key optional; baseURL + model operator-set.
    kind: 'self_hosted', displayName: 'Self-hosted', engine: 'openai',
    baseURL: '', authModes: ['api_key'],
    models: [{ id: 'llama3.3', label: 'llama3.3 (example)', default: true }],
    emits: ['threshold'],
    editable: ['baseURL', 'model'],
  },
  {
    // The escape hatch — any OpenAI- OR Anthropic-compatible endpoint. The
    // operator picks engine (codex/openai/claude), baseURL, and model on connect.
    kind: 'custom_llm', displayName: 'Custom LLM', engine: 'codex',
    baseURL: '', authModes: ['api_key'],
    models: [],
    emits: ['threshold'],
    editable: ['baseURL', 'model', 'engine'],
  },
]);

// ── Derived lookups ────────────────────────────────────────────────────────────
const BY_KIND: ReadonlyMap<string, LlmProviderDescriptor> = new Map(
  LLM_PROVIDERS.map((p) => [p.kind, p]),
);

/** Every LLM connector kind (the catalog's `ai` category). */
export const LLM_PROVIDER_KINDS: readonly string[] = LLM_PROVIDERS.map((p) => p.kind);

export function isLlmKind(kind: string): boolean {
  return BY_KIND.has(kind);
}

export function llmDescriptor(kind: string): LlmProviderDescriptor | undefined {
  return BY_KIND.get(kind);
}

/** The model AGENT_MODEL gets when an agent is switched to this provider. */
export function defaultModelFor(kind: string): string | undefined {
  const d = BY_KIND.get(kind);
  return d?.models.find((m) => m.default)?.id ?? d?.models[0]?.id;
}

// ── Connector factory ──────────────────────────────────────────────────────────
// Builds the registry `Connector` from a descriptor + its action handlers, so a
// provider's kind/displayName/authModes/emits have ONE source (the descriptor).
// The LLM is the engine, not an agent tool, so v1 connectors expose only the
// cost_card refresh action passed in here.
export function buildLlmConnector(
  kind: string,
  actions?: ReadonlyArray<ConnectorActionDefinition>,
): Connector {
  const d = BY_KIND.get(kind);
  if (!d) throw new Error(`buildLlmConnector: '${kind}' is not an LLM provider descriptor`);
  return {
    kind: d.kind as Connector['kind'],
    displayName: d.displayName,
    authModes: d.authModes,
    emits: d.emits,
    ...(actions ? { actions } : {}),
  };
}
