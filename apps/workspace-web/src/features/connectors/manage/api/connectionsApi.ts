// 🟦 PRESENTATION LAYER — WS-CONNECTORS-PLATFORM connections client.
//
// Backend (services/workspaces-api/src/modules/connectors/ConnectorsController.ts):
//   GET    /v1/workspaces/:id/connectors/catalog                       → catalog
//   GET    /v1/workspaces/:id/connectors                               → active bindings
//   POST   /v1/workspaces/:id/connectors/:kind/connections             → LLM paste flow (D52)
//   POST   /v1/workspaces/:id/connectors/:kind/oauth/start             → OAuth code-grant init
//   DELETE /v1/workspaces/:id/connectors/:bindingId                    → revoke
//
// 2026-05-24: Replaces apps/console-web/src/features/vault/api/vaultApi.ts —
// the WS-ISO PR5 vault key/name surface was operator-shaped (raw key names);
// the new surface is connector-shaped (kind + authMode + payload). The vault
// is still the encrypted store under the hood — only the abstraction at the
// API layer changed.

import { workspaceApiClient } from '@/shared/api/client'

// ── Catalog (what the workspace CAN connect) ────────────────────────────────
export interface CatalogEntry {
  kind: ConnectorKind
  displayName: string
  authModes: readonly AuthMode[]
  scopes: readonly string[]
  configured: boolean // true iff the OAuth client env vars are present (Stripe/Slack/GitHub)
  /** True iff the connector has an inbound webhook adapter registered
   *  (see services/workspaces-api/src/modules/connectors/webhooks/dispatcher.ts).
   *  Gates the "Triggers" affordance — without a webhook surface the URL
   *  would 404 and the operator would be confused. */
  inbound: boolean
  /** Free-text product category from the backend descriptor (e.g. 'E-commerce',
   *  'Accounting'). The page maps this to a coarse display bucket via
   *  `bucketForCategoryText`. Null for hand-built kinds (the FE curated map
   *  classifies those). */
  category?: string | null
  /** Registrable brand domain (e.g. 'shopify.com'), derived server-side from the
   *  connector's API baseURL. Powers the favicon-based logo for the long tail of
   *  connectors no curated icon set carries. Null when no brand domain is
   *  knowable (per-tenant hosts) or a curated glyph already covers the kind. */
  brandDomain?: string | null
}

// Catalog grew from 6 → 17 in WS-CONNECTORS-MARKETPLACE (2026-05-24). Mirrors
// services/workspaces-api/src/modules/connectors/types.ts:CONNECTOR_KINDS.
export type ConnectorKind =
  // WS4 Phase 1 OAuth (3)
  | 'stripe' | 'slack' | 'github'
  // LLM providers (4) — D52 reshaped + D65 dropped subscription; DeepSeek
  // (Anthropic-compatible, rides the claude engine) added as a paste-key kind.
  | 'anthropic' | 'openai' | 'google' | 'deepseek'
  // LLM-INTEGRATION-UNIFIED top-20 — openai-compatible cloud + open-weight labs +
  // enterprise/self-hosted + custom (catalog is descriptor-driven; see
  // @nomik/widgets/connectors/llmProviders).
  | 'openrouter' | 'groq' | 'cerebras' | 'together' | 'fireworks' | 'deepinfra'
  | 'mistral' | 'xai' | 'moonshot' | 'zai' | 'qwen' | 'perplexity'
  | 'azure_openai' | 'self_hosted' | 'custom_llm'
  // Marketplace SaaS (8)
  | 'hubspot' | 'notion' | 'linear' | 'google_workspace'
  | 'salesforce' | 'jira' | 'intercom' | 'zendesk'
  // Omnichannel messaging / voice (4) + BYO speech providers (2, WS5 G5)
  | 'whatsapp' | 'twilio' | 'vapi' | 'livekit_voice'
  | 'deepgram' | 'cartesia'
  // Financial (10) — handoff §6A
  | 'qonto' | 'revolut' | 'wise'
  | 'mercury' | 'brex' | 'ramp'
  | 'plaid' | 'gocardless' | 'lemon_squeezy' | 'paddle'
  // Developer / no-code data platforms (3) + automation bridge (1)
  | 'supabase' | 'airtable' | 'cloudflare' | 'zapier'

// Symmetric three-provider model (D52 reshaped + D65, 2026-05-24): every
// LLM kind has the same two-mode shape — api_key (paste) + a federation
// flow (per-provider variant). The earlier 'subscription' mode was dropped
// because Codex subscription OAuth tokens aren't interchangeable with
// standard API keys; see PRODUCT-CONNECTORS.md.
export type AuthMode =
  | 'oauth'            // Stripe/Slack/GitHub + per-user Google Workspace
  | 'api_key'          // LLM paste OR Stripe-style direct keys
  | 'inbound_webhook'  // signature-only, no outbound creds
  | 'wif'              // Anthropic Workload Identity Federation
  | 'wif_admin_minted' // OpenAI admin-key → svc-acct mint
  | 'vertex_wif'       // Google Vertex AI WIF
  | 'google_dwd'       // Google Workspace company-wide domain-wide delegation

// ── Binding scope (CONNECTOR-PRINCIPAL-BINDING) ─────────────────────────────
export type BindingScope = 'workspace' | 'principal'

// ── Binding (an active or revoked connection) ───────────────────────────────
export interface ConnectorBinding {
  id: string
  workspaceId: string
  kind: ConnectorKind
  authMode: AuthMode
  status: 'pending' | 'active' | 'revoked' | 'broken'
  credentialsVaultRef: string | null
  tierDetected: string | null
  lastValidatedAt: string | null
  lastUsedAt: string | null
  createdAt: string
  // CONNECTOR-PRINCIPAL-BINDING (migration 166). NULL = workspace-scope (shared by every member);
  // a UUID = personal-scope (only invokable on behalf of that principal). `label` discriminates a
  // principal's multiple accounts of one kind (shown on the connection row).
  boundPrincipalId?: string | null
  label?: string | null
  // Editable-LLM kinds (custom_llm / self_hosted / azure_openai) only — the
  // backend projects the operator-chosen NON-SECRET model config back onto the
  // row so the agent "Runs on" picker can list a custom endpoint's model(s).
  // Absent on every other kind. `model` is the wire id; `modelLabel` a friendly
  // name; `engine` the worker lane chosen at connect time.
  model?: string | null
  modelLabel?: string | null
  engine?: string | null
}

// ── Personal connection (the cross-workspace `/me/connections` surface) ──────
export interface PersonalConnection {
  id: string
  workspaceId: string
  workspaceName: string
  kind: ConnectorKind
  lastUsedAt: string | null
  label: string | null
}

// ── Paste-flow body (api_key kinds — LLMs + marketplace) ────────────────────
export interface CreateConnectionInput {
  authMode: AuthMode
  /** Per-kind payload shape. The CONTROLLER schema is shape-agnostic
   *  (`z.record(z.string(), z.unknown())`); per-kind validators on the server
   *  do strict shape checking and return `malformed_payload` (→ 412) for any
   *  field deviation. Source of truth for shapes lives next to enforcement —
   *  do NOT duplicate it here (it has rotted in the past):
   *    • LLM kinds (anthropic/openai/google) — see services/workspaces-api/
   *      src/modules/connectors/llm/validators.ts (all use { apiKey }).
   *    • Marketplace api_key kinds (twilio/vapi/whatsapp/qonto/wise/mercury/
   *      plaid/gocardless/lemon_squeezy/paddle/supabase/airtable/cloudflare/
   *      zapier) — see services/workspaces-api/src/modules/connectors/
   *      validators/marketplace.ts (ValidateMarketplaceCredentialOpts).
   *    • Form field defs that match each shape — see
   *      packages/widgets/src/connectors/pasteConfig.ts.
   *  Typed loose here at the wire boundary so the modal builds the dict
   *  dynamically without per-kind generic plumbing. */
  payload: Record<string, string>
}

// ── Derive-flow body (one-shot setup flows: admin-key mint, WIF setup) ──────
// The payload shape is deriver-specific. Today: OpenAI admin-mint (kind=openai,
// authMode=wif_admin_minted, payload={ adminKey, projectName? }). Tomorrow:
// Anthropic WIF + Vertex WIF — each registers its own input type next to its
// deriver implementation; the API client surface stays generic.
export interface DeriveCredentialInput {
  authMode: AuthMode
  payload: Record<string, unknown>
}

const headers = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

export const connectionsApi = {
  // List the catalog — every connector the platform supports + whether it's
  // configured (OAuth env vars present). The IntegrationsIndex renders one
  // card per entry.
  catalog: async (workspaceId: string): Promise<CatalogEntry[]> => {
    const res = await workspaceApiClient.get(
      `/v1/workspaces/${workspaceId}/connectors/catalog`,
      { headers: headers(workspaceId) },
    )
    const body = res.data?.data ?? res.data
    return Array.isArray(body?.connectors) ? body.connectors : []
  },

  // List the workspace's existing bindings (active + pending + broken; revoked
  // is filtered server-side per the WS4 Phase 1 repo).
  listBindings: async (workspaceId: string): Promise<ConnectorBinding[]> => {
    const res = await workspaceApiClient.get(
      `/v1/workspaces/${workspaceId}/connectors`,
      { headers: headers(workspaceId) },
    )
    const body = res.data?.data ?? res.data
    return Array.isArray(body?.bindings) ? body.bindings : []
  },

  // Paste-an-API-key flow (LLM kinds: anthropic / openai / google).
  // Backend validates live (5 s test-call); on success the row inserts active +
  // tier_detected is stamped. 412 'validation-failed' carries the provider
  // error inline; 409 'mode-not-allowed' surfaces the ToS guardrail (banned
  // modes like anthropic+subscription rejected at the authModes whitelist).
  create: async (
    workspaceId: string,
    kind: ConnectorKind,
    input: CreateConnectionInput,
  ): Promise<ConnectorBinding> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/connections`,
      input,
      { headers: headers(workspaceId) },
    )
    const body = res.data?.data ?? res.data
    return body.binding as ConnectorBinding
  },

  // Generic one-shot derive flow — one-shot setup payload in, persisted
  // workspace-scoped artifact out (OpenAI admin-key → svc-acct today; WIF
  // setups later). The input payload typically carries SHORT-LIVED secrets
  // that the backend forgets after the deriver runs; only the resulting
  // artifact lands in the vault.
  derive: async (
    workspaceId: string,
    kind: ConnectorKind,
    input: DeriveCredentialInput,
  ): Promise<ConnectorBinding> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/derive`,
      input,
      { headers: headers(workspaceId) },
    )
    const body = res.data?.data ?? res.data
    return body.binding as ConnectorBinding
  },

  // Start the OAuth flow (Stripe / Slack / GitHub). The backend responds with
  // either an explicit JSON body { bindingId, redirectUrl } (SPA-friendly
  // popup mode) or a 302 to the provider — we always request JSON.
  /** Start an OAuth flow. For subdomain-templated providers (Zendesk), pass
   *  `subdomain` so the backend can substitute `{subdomain}` in both the
   *  authorize URL (immediately) and the token URL (carried in state, used
   *  at callback). For everyone else `subdomain` stays undefined. */
  oauthStart: async (
    workspaceId: string,
    kind: ConnectorKind,
    opts?: {
      subdomain?: string
      // CONNECTOR-PRINCIPAL-BINDING §6.2 — for `either` kinds (slack/github/google_workspace), pick
      // 'principal' to bind the connection to just the installing human, or 'workspace' to share it.
      bindingScope?: BindingScope
      // §6.2 loud-consent: required (true) only when connecting a USER-token kind at WORKSPACE scope,
      // which would share the installer's personal account (repos/DMs) with all members + agents.
      acknowledgedSharePersonalAccount?: boolean
    },
  ): Promise<{ bindingId: string; redirectUrl: string }> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/oauth/start`,
      {
        ...(opts?.subdomain ? { subdomain: opts.subdomain } : {}),
        ...(opts?.bindingScope ? { bindingScope: opts.bindingScope } : {}),
        ...(opts?.acknowledgedSharePersonalAccount ? { acknowledgedSharePersonalAccount: true } : {}),
      },
      { headers: { ...headers(workspaceId), Accept: 'application/json' } },
    )
    const body = res.data?.data ?? res.data
    return { bindingId: body.bindingId, redirectUrl: body.redirectUrl }
  },

  // Revoke a binding (operator-initiated disconnect). The row stays in
  // history; the unique partial index (workspace, kind, auth_mode) WHERE
  // active releases so a re-connect is possible.
  revoke: async (workspaceId: string, bindingId: string): Promise<void> => {
    await workspaceApiClient.delete(
      `/v1/workspaces/${workspaceId}/connectors/${bindingId}`,
      { headers: headers(workspaceId) },
    )
  },

  // ── CONNECTOR-PRINCIPAL-BINDING §11.1 — the user-scoped "my connections" surface ───────────
  // Cross-workspace, no X-Workspace-Id header: the signed-in human's own personal bindings.

  /** List the viewer's personal connector bindings across every workspace they belong to. */
  listPersonalConnections: async (): Promise<PersonalConnection[]> => {
    const res = await workspaceApiClient.get('/v1/me/connections')
    const body = res.data?.data ?? res.data
    return Array.isArray(body?.connections) ? body.connections : []
  },

  /** Disconnect one of the viewer's OWN personal bindings (ownership enforced server-side). */
  disconnectPersonalConnection: async (bindingId: string): Promise<void> => {
    await workspaceApiClient.delete(`/v1/me/connections/${bindingId}`)
  },

  // ── Phase E inbound webhooks (handoff §6C) ─────────────────────────────
  //
  // Operator registers a signing secret with the platform AFTER they paste
  // the platform's webhook URL into the provider's UI. Status query feeds
  // the Triggers tab UI (recent deliveries + secret-set indicator).

  /** UPSERT the signing secret for a binding's inbound webhook surface.
   *  Backend stores it under vault key `connector:<kind>:<bindingId>:webhook_secret`. */
  registerWebhookSecret: async (
    workspaceId: string,
    kind: ConnectorKind,
    bindingId: string,
    secret: string,
  ): Promise<{ binding_id: string; kind: string; webhook_url: string; rotated_at: string }> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/${bindingId}/webhook-secret`,
      { secret },
      { headers: headers(workspaceId) },
    )
    return res.data?.data ?? res.data
  },

  /** GET the per-binding webhook status — secret_set + recent_triggers
   *  feed for the Triggers tab. */
  webhookStatus: async (
    workspaceId: string,
    kind: ConnectorKind,
    bindingId: string,
  ): Promise<WebhookStatus> => {
    const res = await workspaceApiClient.get(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/${bindingId}/webhook-status`,
      { headers: headers(workspaceId) },
    )
    return (res.data?.data ?? res.data) as WebhookStatus
  },

  /** Tier 3.1 — Fire a synthetic event through the binding's pipeline.
   *  Operator validates that classify → publish → audit → runner → broker
   *  → connector action handler works end-to-end. */
  testFire: async (
    workspaceId: string,
    kind: ConnectorKind,
    bindingId: string,
    opts: { eventClass?: 'approval' | 'mention' | 'threshold' | 'routine'; payload?: Record<string, unknown>; reason?: string } = {},
  ): Promise<TestFireResult> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connectors/${kind}/${bindingId}/test-fire`,
      opts,
      { headers: headers(workspaceId) },
    )
    return (res.data?.data ?? res.data) as TestFireResult
  },

  /** Tier 3.2 — Re-fire an audit-log row's event. Limitation: original
   *  payload isn't preserved on the row, so the replay uses a synthetic
   *  body. Class + kind + binding match the original. */
  replayAuditEvent: async (
    workspaceId: string,
    auditId: string,
  ): Promise<TestFireResult> => {
    const res = await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/connector-audit-log/${auditId}/replay`,
      {},
      { headers: headers(workspaceId) },
    )
    return (res.data?.data ?? res.data) as TestFireResult
  },
}

export interface TestFireResult {
  accepted: boolean
  binding_id: string
  provider_event_id: string
  subject: string
  event_class: 'approval' | 'mention' | 'threshold' | 'routine'
  reason: string
}

export interface WebhookStatus {
  kind: ConnectorKind
  binding_id: string
  webhook_url: string
  secret_set: boolean
  secret_updated_at: string | null
  recent_triggers: Array<{
    /** BigInt-shaped id (string in JSON) — required for replay calls. */
    id: string
    at: string
    event_class: 'approval' | 'mention' | 'threshold' | 'routine' | null
    outcome: 'delivered' | 'signature_invalid' | 'classify_error' | 'publish_failed'
    /** 'webhook' (provider-delivered), 'manual' (test-fire or replay), 'sync'. */
    source: 'webhook' | 'manual' | 'sync'
  }>
}
