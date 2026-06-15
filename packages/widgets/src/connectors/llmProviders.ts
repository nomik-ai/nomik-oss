// LLM provider catalog — the single FRONTEND source of truth.
//
// Mirrors the backend descriptor (services/workspaces-api/.../connectors/llm/
// providers.ts); a cross-package drift test (test/llm-descriptor-consistency-
// test) asserts the two agree on kind/engine/default-model/authModes. Lives in
// @nomik/widgets because BOTH console-web (catalog cards, the per-agent provider
// switch, the agent form) AND workspace-web (chat-inline paste modal) consume it,
// and the backend deliberately does NOT import widgets (it stays frontend-facing).
//
// Adding a provider = ONE row here (+ the ConnectorKind union literal + the
// backend descriptor + the DB CHECK). It collapses the five surfaces that used to
// independently encode provider→engine→model: the catalog meta, the category
// map, the api_key paste fields, the per-agent PROVIDER_RUNTIME lane, and the
// agent-form model menu. See docs/specs/LLM-INTEGRATION-UNIFIED.md.

/** The worker engine that drives a provider (the AGENT_ENGINE value). 'claude' +
 *  'gemini' are native; 'codex'/'openaiCompat' are the priced openaiCompat lane;
 *  'openai' is the local/self-hosted (cost-0) lane. */
export type LlmEngine = 'claude' | 'codex' | 'gemini' | 'openai' | 'openaiCompat'

/** Auth modes an LLM provider supports (subset of the backend AUTH_METHODS). */
export type LlmAuthMode = 'api_key' | 'wif' | 'wif_admin_minted' | 'vertex_wif'

export interface LlmModelOption {
  /** Wire model id (what AGENT_MODEL is set to). */
  readonly id: string
  /** Human label for the picker. */
  readonly label: string
  /** Exactly one per provider — the per-agent-switch lane model. */
  readonly default?: boolean
  /** false ⇒ the UI warns "no tool calling". Default true. */
  readonly toolUse?: boolean
}

/** One way to connect a provider (rendered in the connect-method chooser). */
export interface LlmConnectMethod {
  readonly setup: LlmAuthMode
  readonly label: string
  readonly blurb: string
  readonly audience: 'individual' | 'admin'
}

/** api_key paste-flow copy (consumed by pasteConfig). */
export interface LlmPaste {
  readonly intro: string
  readonly consoleLabel: string
  /** Placeholder for the key field. */
  readonly keyHint: string
}

export interface FeLlmProvider {
  readonly kind: string
  readonly displayName: string
  readonly engine: LlmEngine
  /** Fixed compat endpoint; '' ⇒ SDK default host (anthropic/google direct) OR
   *  user-supplied (custom). */
  readonly baseURL: string
  readonly authModes: readonly LlmAuthMode[]
  readonly models: readonly LlmModelOption[]
  /** Brand hex (no #) — tints the logo + accent UI. */
  readonly brandHex: string
  /** Card one-liner (catalog meta). */
  readonly description: string
  /** "Get a key" docs link. */
  readonly registerAppUrl: string
  /** Per-agent provider-switch label, e.g. "Anthropic — Claude Sonnet 4.6". */
  readonly laneLabel: string
  /** Connect methods when >1 (else derived from authModes). */
  readonly methods?: readonly LlmConnectMethod[]
  /** api_key paste copy — present for paste-capable providers. */
  readonly paste?: LlmPaste
  /** Connect-form fields the operator may edit (custom_llm only). */
  readonly editable?: readonly ('baseURL' | 'model' | 'engine')[]
}

// ── The catalog (mirror of the backend descriptor) ─────────────────────────────
export const FE_LLM_PROVIDERS: readonly FeLlmProvider[] = [
  {
    kind: 'anthropic',
    displayName: 'Anthropic Claude',
    engine: 'claude',
    baseURL: '',
    authModes: ['api_key', 'wif'],
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', default: true },
      { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 — fastest / cheapest' },
    ],
    brandHex: 'D97757',
    description: 'Claude — Sonnet, Haiku, Opus. Paste your sk-ant-api03-… key.',
    registerAppUrl: 'https://console.anthropic.com/settings/keys',
    laneLabel: 'Anthropic — Claude Sonnet 4.6',
    methods: [
      { setup: 'api_key', label: 'Paste an API key', audience: 'individual', blurb: 'Your sk-ant-… key from the Anthropic console.' },
      { setup: 'wif', label: 'Workload Identity Federation', audience: 'admin', blurb: 'Enterprise: your cloud federates in — no key stored, your bills, your revocation.' },
    ],
    paste: { intro: 'Create a key in the Anthropic Console under API Keys.', consoleLabel: 'Anthropic Console', keyHint: 'sk-ant-api03-…' },
  },
  {
    kind: 'deepseek',
    displayName: 'DeepSeek',
    engine: 'claude',
    baseURL: 'https://api.deepseek.com/anthropic',
    authModes: ['api_key'],
    models: [
      { id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', default: true },
      { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
    ],
    brandHex: '5786FE',
    description: 'DeepSeek V4 via its Anthropic-compatible API. Paste your key — runs on the Claude engine.',
    registerAppUrl: 'https://platform.deepseek.com/api_keys',
    laneLabel: 'DeepSeek — V4 Flash',
    paste: { intro: 'Create a key in the DeepSeek platform. DeepSeek V4 runs via its Anthropic-compatible endpoint — your fleet agents use it through the Claude engine.', consoleLabel: 'DeepSeek Platform', keyHint: 'sk-…' },
  },
  {
    kind: 'openai',
    displayName: 'OpenAI',
    engine: 'codex',
    baseURL: 'https://api.openai.com/v1',
    authModes: ['api_key', 'wif_admin_minted'],
    models: [
      { id: 'gpt-5-codex', label: 'GPT-5 Codex', default: true },
      { id: 'gpt-5.5', label: 'GPT-5.5' },
      { id: 'gpt-5.5-pro', label: 'GPT-5.5 Pro' },
    ],
    brandHex: '000000',
    description: 'GPT-4o, GPT-4.x, o-series. Paste your sk-… key.',
    registerAppUrl: 'https://platform.openai.com/api-keys',
    laneLabel: 'OpenAI — GPT-5 Codex',
    methods: [
      { setup: 'api_key', label: 'Paste an API key', audience: 'individual', blurb: 'Your sk-… key from the OpenAI platform.' },
      { setup: 'wif_admin_minted', label: 'Mint a workspace service account', audience: 'admin', blurb: 'Enterprise: one admin key mints a per-workspace key; the admin key is never stored.' },
    ],
    paste: { intro: 'Project keys (sk-proj-…) are recommended — they scope to a single project.', consoleLabel: 'OpenAI Platform', keyHint: 'sk-… / sk-proj-… / sk-svcacct-…' },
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
    brandHex: '4285F4',
    description: 'Gemini — Pro, Flash, Flash-Lite. Paste your AI Studio key.',
    registerAppUrl: 'https://aistudio.google.com/app/apikey',
    laneLabel: 'Google — Gemini 2.5 Flash',
    methods: [
      { setup: 'api_key', label: 'Paste an API key', audience: 'individual', blurb: 'Your AI Studio key.' },
      { setup: 'vertex_wif', label: 'Vertex AI federation', audience: 'admin', blurb: 'Enterprise: run Gemini in your own GCP project via Workload Identity Federation.' },
    ],
    paste: { intro: 'Create a key in Google AI Studio. Restrict it to the Gemini API for least-privilege.', consoleLabel: 'Google AI Studio', keyHint: 'AIza…' },
  },

  // ── Aggregators / open-weight cloud ────────────────────────────────────────
  {
    kind: 'openrouter', displayName: 'OpenRouter', engine: 'codex', baseURL: 'https://openrouter.ai/api/v1', authModes: ['api_key'],
    models: [
      { id: 'openai/gpt-5.5', label: 'GPT-5.5 (via OpenRouter)', default: true },
      { id: 'anthropic/claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (via OpenRouter)' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' },
    ],
    brandHex: '6566F1', description: 'One key, 300+ models — route to any provider via OpenRouter.',
    registerAppUrl: 'https://openrouter.ai/keys', laneLabel: 'OpenRouter — GPT-5.5',
    paste: { intro: 'Create a key in the OpenRouter dashboard. One key reaches every model.', consoleLabel: 'OpenRouter Keys', keyHint: 'sk-or-v1-…' },
  },
  {
    kind: 'groq', displayName: 'Groq', engine: 'codex', baseURL: 'https://api.groq.com/openai/v1', authModes: ['api_key'],
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile', default: true },
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B' },
      { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant' },
    ],
    brandHex: 'F55036', description: 'Fastest open-weight inference (LPU). Llama, GPT-OSS, Qwen.',
    registerAppUrl: 'https://console.groq.com/keys', laneLabel: 'Groq — Llama 3.3 70B',
    paste: { intro: 'Create an API key in the Groq console.', consoleLabel: 'Groq Console', keyHint: 'gsk_…' },
  },
  {
    kind: 'cerebras', displayName: 'Cerebras', engine: 'codex', baseURL: 'https://api.cerebras.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', default: true },
      { id: 'qwen-3-235b-a22b', label: 'Qwen 3 235B' },
    ],
    brandHex: 'F6512E', description: 'Ultra-low-latency open-weight inference on wafer-scale.',
    registerAppUrl: 'https://cloud.cerebras.ai/platform', laneLabel: 'Cerebras — Llama 3.3 70B',
    paste: { intro: 'Create an API key in the Cerebras cloud platform.', consoleLabel: 'Cerebras Cloud', keyHint: 'csk-…' },
  },
  {
    kind: 'together', displayName: 'Together AI', engine: 'codex', baseURL: 'https://api.together.xyz/v1', authModes: ['api_key'],
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo', default: true },
      { id: 'deepseek-ai/DeepSeek-V3', label: 'DeepSeek V3' },
      { id: 'Qwen/Qwen2.5-72B-Instruct-Turbo', label: 'Qwen 2.5 72B Turbo' },
    ],
    brandHex: '0F6FFF', description: 'Open-weight model host — Llama, Qwen, DeepSeek, and more.',
    registerAppUrl: 'https://api.together.xyz/settings/api-keys', laneLabel: 'Together — Llama 3.3 70B',
    paste: { intro: 'Create an API key in your Together AI settings.', consoleLabel: 'Together AI Settings', keyHint: 'together api key' },
  },
  {
    kind: 'fireworks', displayName: 'Fireworks AI', engine: 'codex', baseURL: 'https://api.fireworks.ai/inference/v1', authModes: ['api_key'],
    models: [
      { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', label: 'Llama 3.3 70B', default: true },
      { id: 'accounts/fireworks/models/deepseek-v3', label: 'DeepSeek V3' },
    ],
    brandHex: '5019C5', description: 'Fast open-weight inference with function calling.',
    registerAppUrl: 'https://fireworks.ai/account/api-keys', laneLabel: 'Fireworks — Llama 3.3 70B',
    paste: { intro: 'Create an API key in your Fireworks account.', consoleLabel: 'Fireworks Keys', keyHint: 'fw_…' },
  },
  {
    kind: 'deepinfra', displayName: 'DeepInfra', engine: 'codex', baseURL: 'https://api.deepinfra.com/v1/openai', authModes: ['api_key'],
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct', label: 'Llama 3.3 70B', default: true },
      { id: 'Qwen/Qwen2.5-72B-Instruct', label: 'Qwen 2.5 72B' },
    ],
    brandHex: '4A6CF7', description: 'Cheap open-weight inference — Llama, Qwen, Mixtral.',
    registerAppUrl: 'https://deepinfra.com/dash/api_keys', laneLabel: 'DeepInfra — Llama 3.3 70B',
    paste: { intro: 'Create an API token in your DeepInfra dashboard.', consoleLabel: 'DeepInfra Keys', keyHint: 'deepinfra token' },
  },

  // ── Frontier challengers / open-weight labs ────────────────────────────────
  {
    kind: 'mistral', displayName: 'Mistral AI', engine: 'codex', baseURL: 'https://api.mistral.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'mistral-large-latest', label: 'Mistral Large', default: true },
      { id: 'mistral-small-latest', label: 'Mistral Small' },
      { id: 'codestral-latest', label: 'Codestral' },
    ],
    brandHex: 'FA520F', description: 'EU frontier models — Large, Small, Codestral. Paste your key.',
    registerAppUrl: 'https://console.mistral.ai/api-keys', laneLabel: 'Mistral — Large',
    paste: { intro: 'Create an API key in La Plateforme (console.mistral.ai).', consoleLabel: 'Mistral Console', keyHint: 'mistral api key' },
  },
  {
    kind: 'xai', displayName: 'xAI (Grok)', engine: 'codex', baseURL: 'https://api.x.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'grok-4', label: 'Grok 4', default: true },
      { id: 'grok-4-fast', label: 'Grok 4 Fast' },
      { id: 'grok-3-mini', label: 'Grok 3 Mini' },
    ],
    brandHex: '000000', description: 'Grok models from xAI. Paste your xai-… key.',
    registerAppUrl: 'https://console.x.ai', laneLabel: 'xAI — Grok 4',
    paste: { intro: 'Create an API key in the xAI console.', consoleLabel: 'xAI Console', keyHint: 'xai-…' },
  },
  {
    kind: 'moonshot', displayName: 'Moonshot (Kimi)', engine: 'codex', baseURL: 'https://api.moonshot.ai/v1', authModes: ['api_key'],
    models: [
      { id: 'kimi-k2.6', label: 'Kimi K2.6', default: true },
      { id: 'moonshot-v1-128k', label: 'Moonshot v1 128k' },
    ],
    brandHex: '16191E', description: 'Kimi — strong agentic open-weight models from Moonshot.',
    registerAppUrl: 'https://platform.moonshot.ai/console/api-keys', laneLabel: 'Moonshot — Kimi K2.6',
    paste: { intro: 'Create an API key in the Moonshot platform console.', consoleLabel: 'Moonshot Console', keyHint: 'sk-…' },
  },
  {
    kind: 'zai', displayName: 'Z.AI (GLM)', engine: 'codex', baseURL: 'https://api.z.ai/api/paas/v4', authModes: ['api_key'],
    models: [
      { id: 'glm-5.1', label: 'GLM 5.1', default: true },
      { id: 'glm-4.6', label: 'GLM 4.6' },
    ],
    brandHex: '3859FF', description: 'GLM models from Z.ai (Zhipu). Strong agentic coding.',
    registerAppUrl: 'https://z.ai/manage-apikey/apikey-list', laneLabel: 'Z.AI — GLM 5.1',
    paste: { intro: 'Create an API key in the Z.ai API key manager.', consoleLabel: 'Z.AI Keys', keyHint: 'zai api key' },
  },
  {
    kind: 'qwen', displayName: 'Qwen', engine: 'codex', baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', authModes: ['api_key'],
    models: [
      { id: 'qwen-3.6-plus', label: 'Qwen 3.6 Plus', default: true },
      { id: 'qwen-3.6-turbo', label: 'Qwen 3.6 Turbo' },
      { id: 'qwen-3.6-max', label: 'Qwen 3.6 Max' },
    ],
    brandHex: '615CED', description: 'Qwen models via Alibaba DashScope (OpenAI-compatible).',
    registerAppUrl: 'https://bailian.console.aliyun.com', laneLabel: 'Qwen — 3.6 Plus',
    paste: { intro: 'Create an API key in Alibaba Cloud Model Studio (DashScope).', consoleLabel: 'DashScope', keyHint: 'sk-…' },
  },
  {
    kind: 'perplexity', displayName: 'Perplexity', engine: 'codex', baseURL: 'https://api.perplexity.ai', authModes: ['api_key'],
    models: [
      { id: 'sonar-pro', label: 'Sonar Pro', default: true },
      { id: 'sonar', label: 'Sonar' },
      { id: 'sonar-reasoning-pro', label: 'Sonar Reasoning Pro' },
    ],
    brandHex: '20808D', description: 'Search-grounded Sonar models from Perplexity.',
    registerAppUrl: 'https://www.perplexity.ai/settings/api', laneLabel: 'Perplexity — Sonar Pro',
    paste: { intro: 'Create an API key in your Perplexity API settings.', consoleLabel: 'Perplexity API', keyHint: 'pplx-…' },
  },

  // ── Enterprise / self-hosted / custom (editable endpoint) ──────────────────
  {
    kind: 'azure_openai', displayName: 'Azure OpenAI', engine: 'codex', baseURL: '', authModes: ['api_key'],
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5', default: true },
      { id: 'gpt-5.5-pro', label: 'GPT-5.5 Pro' },
    ],
    brandHex: '0078D4', description: 'OpenAI models on your Azure resource. Set your endpoint + key.',
    registerAppUrl: 'https://portal.azure.com', laneLabel: 'Azure OpenAI — GPT-5.5',
    paste: { intro: 'Paste your Azure OpenAI endpoint, deployment (model) name, and key.', consoleLabel: 'Azure Portal', keyHint: 'azure api key' },
    editable: ['baseURL', 'model'],
  },
  {
    kind: 'self_hosted', displayName: 'Self-hosted', engine: 'openai', baseURL: '', authModes: ['api_key'],
    models: [{ id: 'llama3.3', label: 'llama3.3 (example)', default: true }],
    brandHex: '4B5563', description: 'Your own OpenAI-compatible server — Ollama, vLLM, LM Studio.',
    registerAppUrl: '', laneLabel: 'Self-hosted — local model',
    paste: { intro: 'Point at your OpenAI-compatible server URL + model. Key optional for local servers.', consoleLabel: '', keyHint: 'optional (local)' },
    editable: ['baseURL', 'model'],
  },
  {
    kind: 'custom_llm', displayName: 'Custom LLM', engine: 'codex', baseURL: '', authModes: ['api_key'],
    models: [],
    brandHex: '6B7280', description: 'Any OpenAI- or Anthropic-compatible endpoint. You pick URL, engine, model.',
    registerAppUrl: '', laneLabel: 'Custom endpoint',
    paste: { intro: 'Point at any OpenAI- or Anthropic-compatible endpoint. Choose the engine that matches its API format.', consoleLabel: '', keyHint: 'api key (optional)' },
    editable: ['baseURL', 'model', 'engine'],
  },
]

// ── Derived lookups ────────────────────────────────────────────────────────────
const FE_BY_KIND: ReadonlyMap<string, FeLlmProvider> = new Map(FE_LLM_PROVIDERS.map((p) => [p.kind, p]))

export const FE_LLM_KINDS: readonly string[] = FE_LLM_PROVIDERS.map((p) => p.kind)

export function isFeLlmKind(kind: string): boolean {
  return FE_BY_KIND.has(kind)
}

export function feLlmProvider(kind: string): FeLlmProvider | undefined {
  return FE_BY_KIND.get(kind)
}

/** True for the editable-endpoint kinds whose model is operator-supplied at
 *  connect time (custom_llm / self_hosted / azure_openai). Their agent-form
 *  model menu is built from the workspace's actual bindings — not this static
 *  catalog (custom_llm carries no preset models at all). */
export function feIsEditableModelKind(kind: string): boolean {
  return FE_BY_KIND.get(kind)?.editable?.includes('model') ?? false
}

/** The model AGENT_MODEL gets when an agent switches to this provider. */
export function feDefaultModel(kind: string): string | undefined {
  const p = FE_BY_KIND.get(kind)
  return p?.models.find((m) => m.default)?.id ?? p?.models[0]?.id
}

// ── Derived consumers (spread into the existing catalog maps) ───────────────────

/** Catalog-meta entries for the LLM kinds (spread into CONNECTOR_META). */
export function feLlmMetaEntries(): Record<string, {
  description: string; brandHex: string; registerAppUrl?: string
  methods?: readonly LlmConnectMethod[]
}> {
  const out: Record<string, { description: string; brandHex: string; registerAppUrl?: string; methods?: readonly LlmConnectMethod[] }> = {}
  for (const p of FE_LLM_PROVIDERS) {
    out[p.kind] = { description: p.description, brandHex: p.brandHex, registerAppUrl: p.registerAppUrl, ...(p.methods ? { methods: p.methods } : {}) }
  }
  return out
}

type PasteFieldShape = { name: string; label: string; type: 'password' | 'text'; placeholder?: string; help?: string; optional?: boolean }

/** api_key paste-config entries for the LLM kinds (spread into KIND_DETAILS).
 *  Editable providers (Azure / self-hosted / custom_llm) get extra text fields
 *  for baseURL/model/engine so the existing multi-field paste modal can capture
 *  a full custom endpoint — the wire payload becomes {apiKey, baseURL?, model?,
 *  engine?} which the create-connection controller vaults verbatim. */
export function feLlmPasteEntries(): Record<string, {
  displayName: string; intro: string; consoleUrl: string; consoleLabel: string
  fields: ReadonlyArray<PasteFieldShape>
}> {
  const out: Record<string, { displayName: string; intro: string; consoleUrl: string; consoleLabel: string; fields: ReadonlyArray<PasteFieldShape> }> = {}
  for (const p of FE_LLM_PROVIDERS) {
    if (!p.paste) continue
    const keyOptional = p.kind === 'self_hosted' || p.kind === 'custom_llm'
    const fields: PasteFieldShape[] = [
      { name: 'apiKey', label: 'API key', type: 'password', placeholder: p.paste.keyHint, ...(keyOptional ? { help: 'Optional for local servers that need no key.', optional: true } : {}) },
    ]
    if (p.editable?.includes('engine')) {
      fields.push({ name: 'engine', label: 'API format', type: 'text', placeholder: 'codex', help: "codex = OpenAI-compatible · claude = Anthropic-compatible · openai = local OpenAI-compatible" })
    }
    if (p.editable?.includes('baseURL')) {
      fields.push({ name: 'baseURL', label: 'Base URL', type: 'text', placeholder: 'https://…/v1', help: 'The endpoint your model is served from.' })
    }
    if (p.editable?.includes('model')) {
      fields.push({ name: 'model', label: 'Model ID', type: 'text', placeholder: p.models[0]?.id ?? 'model id', help: 'The exact wire model id the endpoint expects.' })
      // A friendly name to find this model by when picking it for an agent — the
      // model id alone (e.g. a hashed deployment slug) is often unreadable.
      // Optional: defaults to the model id when blank.
      fields.push({ name: 'modelLabel', label: 'Model name', type: 'text', placeholder: 'e.g. Neokens', help: 'Friendly name shown in the agent "Runs on" picker. Defaults to the model ID.', optional: true })
    }
    out[p.kind] = {
      displayName: p.displayName,
      intro: p.paste.intro,
      consoleUrl: p.registerAppUrl,
      consoleLabel: p.paste.consoleLabel,
      fields,
    }
  }
  return out
}

/** Per-agent provider-switch lanes (PROVIDER_RUNTIME) for the LLM kinds. */
export function feProviderRuntime(): Record<string, { engine: string; model: string; label: string }> {
  const out: Record<string, { engine: string; model: string; label: string }> = {}
  for (const p of FE_LLM_PROVIDERS) {
    out[p.kind] = { engine: p.engine, model: feDefaultModel(p.kind) ?? '', label: p.laneLabel }
  }
  return out
}
