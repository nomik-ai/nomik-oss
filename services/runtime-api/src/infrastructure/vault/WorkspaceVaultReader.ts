// 🟡 INFRASTRUCTURE LAYER — per-workspace provider-key read for runtime-api.
//
// Closes WS-ISO acceptance bullet #4 (no plaintext provider key on disk / in
// a container): provider keys come from the per-workspace vault, NOT from
// the host's process.env. The fleet-wide host-env injection is the legacy
// pattern this replaces — see `test:provider-key-purge` for the grep guard
// that catches any reintroduction.
//
// 2026-05-24 refactor (WS-CONNECTORS-LLM / Phase 2):
//   • OLD shape — `getProviderKey(workspaceId, keyName)` looked up by raw
//     vault key_name (e.g., 'ANTHROPIC_API_KEY'). Coupled the runtime-api
//     to a magic-string convention that the new connector_binding layer
//     replaces.
//   • NEW shape — `getProviderKey(workspaceId, kind)` walks the
//     connector_binding precedence (subscription > wif/* > api_key) for the
//     given LLM kind, decrypts the vault row pointed to by the highest-
//     priority active binding, and unwraps the JSON-encoded payload from
//     the paste flow ({apiKey: '...'} for api_key mode).
//
// Phase 2 ships only the api_key mode handler. Non-api_key bindings (when
// the catalog's authModes adds them in Phase 4+: subscription, wif,
// wif_admin_minted, vertex_wif) return '' from this method — the engine
// fails loud at API call time. When subscription/WIF flows land, this
// switch fans out to per-mode payload handlers.

import { Database, decryptSecret } from '@nomik/platform';
import { AnthropicWifExchanger } from '../auth/AnthropicWifExchanger';
import { VertexWifExchanger } from '../auth/VertexWifExchanger';

// 'deepseek' rides the Anthropic-compatible endpoint: its api_key binding
// stores { apiKey, baseURL } just like an anthropic-compat binding, so
// getProviderConfig returns both with no extra logic. The fleet auto-route in
// CreateSessionUseCase reads it and overrides the ANTHROPIC_* channel.
//
// LLM-INTEGRATION-UNIFIED widened this from the original 4 to ANY LLM connector
// kind (the top-20 presets + custom_llm). The vault payload for an openai-compat
// preset / custom endpoint stores { apiKey, baseURL, model?, engine? }; the
// runtime reads those back and injects them per-lane (no per-kind branch here).
export type LlmKind = string;

// Precedence order encoded in a CASE expression below. Numeric ordering
// (lower = higher priority); ties broken by created_at DESC.
//
// Symmetric three-provider model (D52 reshaped + D65, 2026-05-24): federation
// modes outrank api_key (they're the enterprise path; if a customer set one
// up they probably want it used). The 'subscription' mode was dropped from
// the AUTH_METHODS enum entirely — OpenAI's Codex subscription OAuth tokens
// aren't interchangeable with standard API keys (Codex-internal envelope
// only), so the cleanest fix was to remove the mode rather than wire a
// brittle translating proxy.
const PRECEDENCE_SQL = `CASE auth_mode
    WHEN 'wif'               THEN 1
    WHEN 'wif_admin_minted'  THEN 1
    WHEN 'vertex_wif'        THEN 1
    WHEN 'api_key'           THEN 2
    ELSE 3
  END`;

interface BindingRow {
  id: string;
  credentials_vault_ref: string | null;
  auth_mode: string;
}

interface CiphertextRow {
  ciphertext: string;
}

export class WorkspaceVaultReader {
  constructor(
    private readonly db: Database,
    // Phase 5b — optional WIF token exchanger for Anthropic. When wired
    // (production deployments), authMode='wif' bindings route through it;
    // when absent (test paths), they return '' and the engine fails loud.
    private readonly anthropicWifExchanger?: AnthropicWifExchanger,
    // Phase 5c — optional Vertex WIF exchanger (2-hop: STS + SA impersonation).
    // Same absence semantics as the Anthropic exchanger.
    private readonly vertexWifExchanger?: VertexWifExchanger,
  ) {}

  /** Resolve the plaintext provider credential for an LLM kind by walking
   *  the connector_binding precedence for the workspace. Returns '' when
   *  no usable binding exists (the calling engine fails loud at API time —
   *  the visible signal pattern, no silent fallback).
   *
   *  Per-mode handling:
   *    • api_key + wif_admin_minted  — vault holds `{ apiKey: '…' }`; unwrap + return.
   *    • wif (Anthropic, Phase 5b)   — vault holds `{ federationRuleId, issuerUrl, audience }`;
   *                                    exchange via AnthropicWifExchanger → short-lived
   *                                    sk-ant-oat01-… (≈1 hour Anthropic-side).
   *    • subscription (Phase 4)       — not yet routed.
   *    • vertex_wif (Phase 5c)        — not yet routed.
   *
   *  The exchanger is per-session — every getProviderKey call mints a fresh
   *  token. Sessions are typically <1h so the token outlives them; agent
   *  containers see no rotation concerns. */
  async getProviderKey(workspaceId: string, kind: LlmKind, principalId?: string): Promise<string> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<BindingRow>(
        `SELECT id, credentials_vault_ref, auth_mode
           FROM workspace.connector_binding
          WHERE kind = $1
            AND status = 'active'
            AND credentials_vault_ref IS NOT NULL
          ORDER BY ${PRECEDENCE_SQL} ASC, created_at DESC
          LIMIT 1`,
        [kind],
      );
      const binding = r.rows[0];
      if (!binding || !binding.credentials_vault_ref) return '';

      // Phase 2 + Phase 5a — api_key (paste flow) and wif_admin_minted
      // (OpenAI admin-key → svc-acct mint) share the vault payload shape
      // `{ apiKey: '…' }`. Phase 5b — Anthropic wif routes through the WIF
      // exchanger (per-session jwt-bearer). Phase 5c — Google vertex_wif
      // routes through the 2-hop Vertex exchanger (STS + SA impersonation).
      // Subscription (Codex device flow, Phase 4) is the remaining mode;
      // returns '' until its handler ships → engine fails loud at first
      // inference call (visible signal, no silent fallback).
      if (binding.auth_mode === 'wif' && kind === 'anthropic') {
        return this.exchangeAnthropicWif(workspaceId, principalId, binding);
      }
      if (binding.auth_mode === 'vertex_wif' && kind === 'google') {
        return this.exchangeVertexWif(workspaceId, principalId, binding);
      }
      if (binding.auth_mode !== 'api_key' && binding.auth_mode !== 'wif_admin_minted') return '';

      const ct = await this.db.query<CiphertextRow>(
        `SELECT ciphertext FROM workspace.vault_secrets WHERE key_name = $1 AND workspace_id = $2 LIMIT 1`,
        [binding.credentials_vault_ref, workspaceId],
      );
      if (!ct.rows[0]) return '';

      const plaintext = decryptSecret(ct.rows[0].ciphertext, workspaceId);

      // The paste flow JSON-encodes the payload (e.g., { apiKey: '...' })
      // before vaulting; unwrap it here. Defensive: a plaintext that isn't
      // valid JSON is treated as a raw-string key (forward-compat for
      // anyone who manually seeds the vault with a bare key string).
      const apiKey = this.extractApiKey(plaintext);
      if (apiKey) {
        // Best-effort last_used_at stamp — separate query so a transient
        // failure here doesn't drop the key-read result. The void cast is
        // explicit fire-and-forget.
        void this.db.query(
          `UPDATE workspace.connector_binding SET last_used_at = now() WHERE id = $1`,
          [binding.id],
        ).catch(() => undefined);
      }
      return apiKey;
    });
  }

  /** Anthropic WIF (Phase 5b) — exchange the stored config for a 1-hour
   *  sk-ant-oat01-… token. Returns '' on any failure so the engine fails
   *  loud at API call time (consistent with the api_key empty-string
   *  pattern). The exchanger throws a typed error; we swallow it after
   *  logging via the workspace's audit surface (best-effort — failure is
   *  also surfaced by the empty-string return). */
  private async exchangeAnthropicWif(
    workspaceId: string,
    principalId: string | undefined,
    binding: BindingRow,
  ): Promise<string> {
    if (!this.anthropicWifExchanger) {
      // Exchanger not wired (test paths). Return empty so the engine fails
      // visibly rather than silently appearing to work.
      return '';
    }
    if (!binding.credentials_vault_ref) return '';
    const ct = await this.db.query<CiphertextRow>(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE key_name = $1 AND workspace_id = $2 LIMIT 1`,
      [binding.credentials_vault_ref, workspaceId],
    );
    if (!ct.rows[0]) return '';
    const plaintext = decryptSecret(ct.rows[0].ciphertext, workspaceId);

    let config: { federationRuleId?: string; issuerUrl?: string; audience?: string };
    try {
      config = JSON.parse(plaintext) as typeof config;
    } catch {
      return '';
    }
    if (!config.federationRuleId || !config.issuerUrl || !config.audience) return '';

    try {
      const token = await this.anthropicWifExchanger.exchange(
        workspaceId,
        principalId ?? workspaceId,
        {
          federationRuleId: config.federationRuleId,
          issuerUrl: config.issuerUrl,
          audience: config.audience,
        },
      );
      void this.db.query(
        `UPDATE workspace.connector_binding SET last_used_at = now() WHERE id = $1`,
        [binding.id],
      ).catch(() => undefined);
      return token;
    } catch {
      return '';
    }
  }

  /** Google Vertex WIF (Phase 5c) — exchange the stored config via STS +
   *  SA impersonation for a 1-hour cloud-platform-scoped access token.
   *  Same fail-loud-at-empty semantics as the Anthropic WIF path. */
  private async exchangeVertexWif(
    workspaceId: string,
    principalId: string | undefined,
    binding: BindingRow,
  ): Promise<string> {
    if (!this.vertexWifExchanger) return '';
    if (!binding.credentials_vault_ref) return '';
    const ct = await this.db.query<CiphertextRow>(
      `SELECT ciphertext FROM workspace.vault_secrets WHERE key_name = $1 AND workspace_id = $2 LIMIT 1`,
      [binding.credentials_vault_ref, workspaceId],
    );
    if (!ct.rows[0]) return '';
    const plaintext = decryptSecret(ct.rows[0].ciphertext, workspaceId);

    let config: {
      gcpProjectId?: string;
      workloadIdentityPool?: string;
      serviceAccountEmail?: string;
      audience?: string;
      issuerUrl?: string;
    };
    try {
      config = JSON.parse(plaintext) as typeof config;
    } catch {
      return '';
    }
    if (
      !config.gcpProjectId ||
      !config.workloadIdentityPool ||
      !config.serviceAccountEmail ||
      !config.audience ||
      !config.issuerUrl
    ) {
      return '';
    }

    try {
      const token = await this.vertexWifExchanger.exchange(
        workspaceId,
        principalId ?? workspaceId,
        {
          gcpProjectId: config.gcpProjectId,
          workloadIdentityPool: config.workloadIdentityPool,
          serviceAccountEmail: config.serviceAccountEmail,
          audience: config.audience,
          issuerUrl: config.issuerUrl,
        },
      );
      void this.db.query(
        `UPDATE workspace.connector_binding SET last_used_at = now() WHERE id = $1`,
        [binding.id],
      ).catch(() => undefined);
      return token;
    } catch {
      return '';
    }
  }

  private extractApiKey(plaintext: string): string {
    try {
      const obj = JSON.parse(plaintext) as unknown;
      if (obj && typeof obj === 'object' && 'apiKey' in obj) {
        const k = (obj as { apiKey: unknown }).apiKey;
        if (typeof k === 'string' && k.length > 0) return k;
      }
    } catch {
      // Fall through — not JSON, treat as raw string.
    }
    return plaintext;
  }

  /** Sibling of getProviderKey that returns `{ apiKey, baseURL? }` so a custom
   *  endpoint (e.g. DeepSeek's anthropic-compat URL `https://api.deepseek.com/anthropic`)
   *  bound to the workspace's anthropic kind reaches the session's env at boot.
   *  Falls through every code path of getProviderKey identically; the only
   *  delta is the return shape. */
  async getProviderConfig(workspaceId: string, kind: LlmKind, principalId?: string): Promise<{ apiKey: string; baseURL?: string; model?: string; engine?: string }> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<BindingRow>(
        `SELECT id, credentials_vault_ref, auth_mode
           FROM workspace.connector_binding
          WHERE kind = $1
            AND status = 'active'
            AND credentials_vault_ref IS NOT NULL
          ORDER BY ${PRECEDENCE_SQL} ASC, created_at DESC
          LIMIT 1`,
        [kind],
      );
      const binding = r.rows[0];
      if (!binding || !binding.credentials_vault_ref) return { apiKey: '' };
      // WIF / vertex_wif paths don't carry baseURL today — fall back to the
      // string-only getProviderKey for those modes (no behavior change).
      if (binding.auth_mode === 'wif' && kind === 'anthropic') {
        return { apiKey: await this.exchangeAnthropicWif(workspaceId, principalId, binding) };
      }
      if (binding.auth_mode === 'vertex_wif' && kind === 'google') {
        return { apiKey: await this.exchangeVertexWif(workspaceId, principalId, binding) };
      }
      if (binding.auth_mode !== 'api_key' && binding.auth_mode !== 'wif_admin_minted') return { apiKey: '' };

      const ct = await this.db.query<CiphertextRow>(
        `SELECT ciphertext FROM workspace.vault_secrets WHERE key_name = $1 AND workspace_id = $2 LIMIT 1`,
        [binding.credentials_vault_ref, workspaceId],
      );
      if (!ct.rows[0]) return { apiKey: '' };

      const plaintext = decryptSecret(ct.rows[0].ciphertext, workspaceId);

      let apiKey = '';
      let baseURL: string | undefined;
      let model: string | undefined;
      let engine: string | undefined;
      try {
        const obj = JSON.parse(plaintext) as { apiKey?: unknown; baseURL?: unknown; model?: unknown; engine?: unknown };
        if (typeof obj.apiKey === 'string') apiKey = obj.apiKey;
        if (typeof obj.baseURL === 'string' && obj.baseURL.length > 0) baseURL = obj.baseURL;
        // Editable providers (custom_llm / self_hosted / azure_openai) vault the
        // operator's chosen model + engine alongside the key.
        if (typeof obj.model === 'string' && obj.model.length > 0) model = obj.model;
        if (typeof obj.engine === 'string' && obj.engine.length > 0) engine = obj.engine;
      } catch {
        // Not JSON — treat as raw key string; no baseURL/model/engine.
        apiKey = plaintext;
      }
      if (apiKey) {
        void this.db.query(
          `UPDATE workspace.connector_binding SET last_used_at = now() WHERE id = $1`,
          [binding.id],
        ).catch(() => undefined);
      }
      return { apiKey, ...(baseURL ? { baseURL } : {}), ...(model ? { model } : {}), ...(engine ? { engine } : {}) };
    });
  }
}
