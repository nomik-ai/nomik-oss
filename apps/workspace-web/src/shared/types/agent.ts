// Matches agents-api Agent.toPublicData() — full lifecycle vocabulary.
// `resting` = persisted domain standby (rest/wake pair); `retired` = terminal,
// decommissioned (historical row). Distinct from the ephemeral runtime standby
// that surfaces as `paused`.
export type AgentStatus = 'active' | 'paused' | 'stopped' | 'error' | 'resting' | 'retired'
export type AgentType = 'task' | 'assistant' | 'automation' | 'monitor'
export type AgentPriority = 'low' | 'medium' | 'high' | 'critical'
// Identity-collapse Phase 1 (agents-api mig 020): schema-canonical type discriminator.
export type AgentKind = 'oracle' | 'specialist' | 'orchestrator'

export interface AgentConfig {
  maxExecutions?: number
  timeout?: number
  retryAttempts?: number
  memoryLimit?: string
  environment?: Record<string, string>
}

export interface Agent {
  id: string
  name: string
  // Nullable in agents-api (agent.agents.description is a nullable text column;
  // toPublicData passes it through). Consumers must tolerate null.
  description: string | null
  type: AgentType
  status: AgentStatus
  priority: AgentPriority
  config: AgentConfig
  tags: string[]
  /** Machine-routing skills (agents.skills TEXT[]) — serialized by
   *  Agent.toPublicData(); the Workflow agent_task selector matches on these. */
  skills?: string[]
  lastExecution: string | null
  createdAt: string
  updatedAt: string
  /** Set by agents-api StartAgentUseCase.linkRuntimeSession after runtime-api
   *  provisions the sandbox. Null means the row exists in PG but the container
   *  hasn't reported a session id yet — used by the "Booting…" indicator. */
  runtimeSessionId?: string | null
  /** Operator-facing role label. Free-form ('oracle', 'cfo', 'engineer', etc.). */
  role?: string | null
  /** next-UX P4 (fleet squad-grouping) — the squad this agent belongs to (the source template's id,
   *  stamped on squad-instantiate). Null for manually-created / single-agent-template agents. The
   *  fleet roster groups by this + labels the group via the template catalog. */
  squadId?: string | null
  /** Identity-collapse Phase 1: schema-canonical type discriminator (mig 020).
   *  'oracle' replaces the old role='oracle' detection. */
  kind?: AgentKind
  /** Identity-collapse Phase 2: operator-editable identity text — the primary
   *  free-text "who you are" blob (mig 021). NULL = force re-edit (specialists
   *  whose old structured persona fields were stripped). */
  identityText?: string | null
  /** Identity-collapse Phase 2: optimistic-concurrency token used as ETag for
   *  the persona PATCH path (mig 021 + workspaces-api PATCH /persona). */
  personaVersion?: number
  /** Per-agent runtime lane (agents.engine/model columns). Read-only here;
   *  set at create or via the "Switch provider" recreate flow. Used to show the
   *  agent's current provider. */
  engine?: string | null
  model?: string | null
  /** 🧭 AUTO MODEL ROUTING — legacy boolean (auto vs pinned). Prefer `modelMode`. */
  autoModel?: boolean
  /** 🧭 AUTO MODEL ROUTING — the per-agent routing strategy: 'auto' (best model+effort per task),
   *  'eco' (cheapest that does the job), or 'fixed' (pin `model`). Projected by toPublicData; the
   *  agent-build + AgentCard selectors seed from this. See docs/specs/AUTO-MODEL-ROUTING.md. */
  modelMode?: 'auto' | 'eco' | 'fixed'
  /** next-UX P4 frame 22 — external-brain link (mig 030). When engine==='external' the agent's brain
   *  lives off-sandbox at a workspace.external_agent binding; `externalBindingId` points at it and
   *  `grantedTools` snapshots the reach it was granted. Null for in-sandbox agents. */
  externalBindingId?: string | null
  grantedTools?: string[] | null
}

// Mirror of the backend AgentTemplateSpec — used by the squad-template
// detail page to send a cherry-picked / edited / appended list of agents
// alongside the templateId.
export interface AgentSpec {
  badge: string
  role: string
  model: string
  engine?: string
  type: AgentType
  expertise: string[]
  skills?: string[]
  personality?: { traits: string[]; tone: string }
  goals?: string[]
  contactFor?: string
  instructions?: string
}

// Identity-collapse Phase 2 (agents-api mig 021): the persona JSONB shrinks to
// standby + display fields. The retired structured fields (expertise / skills /
// personality / goals / contactFor / instructions) are folded into the new
// `identityText` column. Kept here for back-compat with squad-template specs
// that still carry them — the backend's composeIdentityFromSpec concatenates
// them into identityText on materialise.
export interface AgentPersona {
  /** Standby exemption — Nomik + always-on specialists set this. */
  alwaysOn?: boolean
  /** Modern alias for alwaysOn (derivePersonaStandby reads both). */
  neverSleep?: boolean
  /** Per-agent standby idle threshold in minutes; overrides the fleet env. */
  standbyIdleMinutes?: number
  /** Cost-floor signal (the worker won't pick Opus models for this agent). */
  noOpus?: boolean
  /** Per-agent LLM provider pin (the connector kind — 'anthropic', 'openai',
   *  'groq', …). Set at create or via the Switch-provider recreate; runtime-api
   *  resolves THIS binding's key + baseURL. Omitted → routed by (engine, model)
   *  for the claude-lane providers (anthropic/deepseek). */
  provider?: string
  /** 🧭 AUTO MODEL ROUTING — legacy boolean (auto vs pinned). Prefer `modelMode`. */
  autoModel?: boolean
  /** 🧭 AUTO MODEL ROUTING — routing strategy persisted on the agent: 'auto' (default), 'eco'
   *  (cost-minimizing), or 'fixed' (pin `model`). Read by runtime-api → AGENT_MODEL_MODE. */
  modelMode?: 'auto' | 'eco' | 'fixed'
  /** Display fields (mirror agents.name + agents.role columns). */
  name?: string
  role?: string
  /** Identity-collapse Phase 2: folded back into the persona JSON by mig 022's
   *  read-side SECDEF projection. Operators edit it via the dedicated
   *  identity_text column (not via persona patches). */
  identity_text?: string | null
  /** Identity-collapse Phase 2b: optimistic-concurrency token (mig 021 + 023). */
  persona_version?: number
  /** Identity-collapse Phase 1: type discriminator folded in by mig 022. */
  kind?: AgentKind
  /** Identity-collapse Phase 3: curated routing keywords (mig 024 fold). */
  tags?: string[]
}

export interface CreateAgentRequest {
  // Required for the direct-create path. When `templateId` is set this is
  // optional (single-agent templates pre-fill, squad templates ignore it).
  name?: string
  description?: string
  type?: AgentType
  priority?: AgentPriority
  tags?: string[]
  /** Machine-routing skills (agents.skills TEXT[], GIN-indexed) — what the
   *  Workflow agent_task selector resolves against. Distinct from `tags`
   *  (free-form routing keywords) and from the identityText prose. */
  skills?: string[]
  config?: AgentConfig
  // Runtime knobs — see AgentController.createAgentSchema. `engine`/`model`
  // pick the SDK lane and the model; `persona` is the worker's bake-in blob.
  engine?: string
  model?: string
  /** Identity-collapse Phase 2: the operator-editable identity text (column,
   *  not persona JSONB). The backend's CreateAgentUseCase will concatenate
   *  template structured fields into this if the caller omits it. */
  identityText?: string
  /** Persona JSONB — limited to standby + display fields post-collapse. The
   *  structured fields are gone; pass identityText instead. */
  persona?: AgentPersona
  // Template-driven create. Backend fetches the template via S2S and
  // materialises 1 (kind='agent') or N (kind='squad') agents. Response is
  // always `{ agents: Agent[] }` regardless of mode.
  templateId?: string
  // Squad-template override list. When set, backend uses THIS array instead
  // of the template's full spec.agents — supports per-agent cherry-pick,
  // edits, and brand-new entries from the detail-page picker.
  agents?: AgentSpec[]
}

export interface UpdateAgentRequest {
  name?: string
  description?: string
  priority?: AgentPriority
  config?: AgentConfig
  /** Machine-routing skills (agents.skills TEXT[]) — editable post-create
   *  (gap 3.5). The entity validates/normalises (≤64 × 64 chars, deduped). */
  skills?: string[]
}

export const AGENT_TYPES = ['task', 'assistant', 'automation', 'monitor'] as const satisfies readonly AgentType[]
export const AGENT_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const satisfies readonly AgentPriority[]
