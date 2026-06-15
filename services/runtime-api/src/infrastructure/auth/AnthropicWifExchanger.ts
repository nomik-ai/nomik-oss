// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-LLM Phase 5b: Anthropic WIF.
//
// Per-session token exchange for bindings stored with authMode='wif'. The
// WorkspaceVaultReader walks the connector_binding precedence for the
// workspace; when the highest-priority active anthropic binding is 'wif',
// it dispatches to this exchanger instead of unwrapping a static api_key.
//
// The exchanger:
//   1. Loads the WIF config (federationRuleId, issuerUrl, audience) from the
//      vault — the AnthropicWifSetupDeriver wrote it at setup time.
//   2. Loads the active platform signing key from auth.jwt_keys (same
//      keyring accounts-api uses for human tokens + mintAgentJwt uses for
//      AGENT_API_TOKEN). 5-minute signer cache mirrors AgentJwtMinter so a
//      burst of session-creates doesn't hammer the DB.
//   3. Signs an RFC 7523 assertion JWT — iss/sub/aud from the config,
//      subject=workspace_id, workload={ workspace_id, principal_id }.
//   4. POSTs to https://api.anthropic.com/v1/oauth/token with
//      grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer + assertion.
//   5. Returns the resulting short-lived sk-ant-oat01-… token (default 1h
//      validity per Anthropic).
//
// The exchanger does NOT cache the resulting access token — Anthropic
// returns a fresh one per exchange, sessions are typically <1h, and
// caching across sessions would require revocation tracking we don't
// have. The signer is cached; the exchange itself is per-session.
//
// Failure → throws a typed error. WorkspaceVaultReader catches and returns
// '' (the same fail-loud-at-API-time pattern the api_key path uses).

import { Database, loadActiveSigningKey, mintWifAssertion, type ActiveSigningKey } from '@nomik/platform';
import type { Logger } from 'winston';
import { appEnv } from '../config/environment';

const SIGNER_TTL_MS = appEnv.jwt.wifSignerTtlMs;
const TOKEN_ENDPOINT = 'https://api.anthropic.com/v1/oauth/token';
const EXCHANGE_TIMEOUT_MS = 10_000;

export interface AnthropicWifConfig {
  federationRuleId: string;
  issuerUrl: string;
  audience: string;
}

export class AnthropicWifExchangeError extends Error {
  readonly reason: 'invalid_config' | 'sign_failed' | 'exchange_rejected' | 'provider_unreachable' | 'no_token_in_response';
  readonly providerStatus?: number;
  constructor(reason: AnthropicWifExchangeError['reason'], message: string, providerStatus?: number) {
    super(message);
    this.reason = reason;
    this.providerStatus = providerStatus;
  }
}

export class AnthropicWifExchanger {
  private signer: { key: ActiveSigningKey; cachedAt: number } | null = null;

  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /** Exchange the workspace's WIF config for a short-lived sk-ant-oat01-…
   *  token. The runtime injects the return value as ANTHROPIC_API_KEY into
   *  the container env at session-create.
   *
   *  Throws AnthropicWifExchangeError on any failure; the caller
   *  (WorkspaceVaultReader) catches + returns '' so the engine fails loud
   *  at first inference call. */
  async exchange(workspaceId: string, principalId: string, config: AnthropicWifConfig): Promise<string> {
    if (!config.federationRuleId || !config.issuerUrl || !config.audience) {
      throw new AnthropicWifExchangeError('invalid_config', 'wif config missing required fields');
    }

    const signer = await this.getSigner();
    if (!signer) {
      throw new AnthropicWifExchangeError('sign_failed', 'no active signing key in auth.jwt_keys');
    }

    let assertion: string;
    try {
      assertion = mintWifAssertion({
        privatePem: signer.privatePem,
        kid: signer.kid,
        issuer: config.issuerUrl,
        subject: workspaceId,
        audience: config.audience,
        workloadClaims: { workspace_id: workspaceId, principal_id: principalId },
        // RFC 7523 §3: assertions SHOULD be short-lived. 5 min covers any
        // realistic exchange latency without offering useful replay window.
        expiresIn: '5m',
      });
    } catch (err) {
      throw new AnthropicWifExchangeError(
        'sign_failed',
        `assertion sign failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let res: Response;
    try {
      res = await fetch(TOKEN_ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      const why = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : (err instanceof Error ? err.message : String(err));
      throw new AnthropicWifExchangeError('provider_unreachable', `anthropic token endpoint: ${why}`);
    }

    if (!res.ok) {
      const body = await safeReadText(res);
      throw new AnthropicWifExchangeError(
        'exchange_rejected',
        `anthropic returned ${res.status}: ${body.slice(0, 300)}`,
        res.status,
      );
    }

    let json: { access_token?: string; token_type?: string; expires_in?: number };
    try {
      json = (await res.json()) as typeof json;
    } catch (err) {
      throw new AnthropicWifExchangeError(
        'no_token_in_response',
        `anthropic returned non-json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!json.access_token || typeof json.access_token !== 'string') {
      throw new AnthropicWifExchangeError('no_token_in_response', 'response missing access_token');
    }
    return json.access_token;
  }

  private async getSigner(): Promise<ActiveSigningKey | null> {
    const now = Date.now();
    if (this.signer && now - this.signer.cachedAt < SIGNER_TTL_MS) {
      return this.signer.key;
    }
    const key = await loadActiveSigningKey(this.db);
    if (!key) return null;
    this.signer = { key, cachedAt: now };
    return key;
  }
}

async function safeReadText(r: Response): Promise<string> {
  try { return await r.text(); } catch { return `HTTP ${r.status}`; }
}
