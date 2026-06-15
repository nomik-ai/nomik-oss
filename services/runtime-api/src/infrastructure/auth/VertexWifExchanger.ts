// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-LLM Phase 5c: Google Vertex WIF.
//
// Per-session token exchange for bindings with authMode='vertex_wif'. Sibling
// to AnthropicWifExchanger; same shape, different protocol — TWO HOPS:
//
//   Hop 1: STS token exchange (RFC 8693)
//     POST https://sts.googleapis.com/v1/token
//       grant_type        = urn:ietf:params:oauth:grant-type:token-exchange
//       audience          = <pool provider's full URL>
//       scope             = https://www.googleapis.com/auth/cloud-platform
//       requested_token_type = urn:ietf:params:oauth:token-type:access_token
//       subject_token     = <our RS256 JWT assertion>
//       subject_token_type = urn:ietf:params:oauth:token-type:jwt
//     → federated access token (1-hour)
//
//   Hop 2: Service account impersonation
//     POST https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/<sa>:generateAccessToken
//       Authorization: Bearer <federated-access-token>
//       Body: { scope: ['https://www.googleapis.com/auth/cloud-platform'] }
//     → impersonated SA access token (default 1-hour)
//
// The SA access token is what the runtime injects (typically as
// GOOGLE_API_KEY for the gemini engine adapter, or what the Vertex AI SDK
// reads via the GoogleAuth library when explicit creds are passed in).
//
// 5-minute signer cache mirrors AnthropicWifExchanger + AgentJwtMinter.
// Each call mints a fresh assertion + does both HTTP hops; we do NOT cache
// the resulting SA token across sessions (sessions are typically <1h,
// caching would require revocation tracking we don't have).

import { Database, loadActiveSigningKey, mintWifAssertion, type ActiveSigningKey } from '@nomik/platform';
import type { Logger } from 'winston';
import { appEnv } from '../config/environment';

const SIGNER_TTL_MS = appEnv.jwt.wifSignerTtlMs;
const STS_ENDPOINT = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS_BASE = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';
const EXCHANGE_TIMEOUT_MS = 10_000;
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

export interface VertexWifConfig {
  gcpProjectId: string;
  workloadIdentityPool: string;
  serviceAccountEmail: string;
  audience: string;
  issuerUrl: string;
}

/** Vertex WIF errors map per-hop so operators can diagnose:
 *    invalid_config         — caller passed an incomplete config (defensive)
 *    sign_failed            — no active signing key / JWT sign threw
 *    sts_rejected           — Hop 1 (STS) returned non-2xx (wrong audience,
 *                             subject predicate didn't match, etc.)
 *    impersonation_failed   — Hop 2 (iamcredentials) returned non-2xx (SA
 *                             not impersonatable by the federated identity)
 *    provider_unreachable   — fetch timeout / DNS / TLS
 *    no_token_in_response   — 2xx with malformed body  */
export class VertexWifExchangeError extends Error {
  readonly reason:
    | 'invalid_config'
    | 'sign_failed'
    | 'sts_rejected'
    | 'impersonation_failed'
    | 'provider_unreachable'
    | 'no_token_in_response';
  readonly providerStatus?: number;
  constructor(reason: VertexWifExchangeError['reason'], message: string, providerStatus?: number) {
    super(message);
    this.reason = reason;
    this.providerStatus = providerStatus;
  }
}

export class VertexWifExchanger {
  private signer: { key: ActiveSigningKey; cachedAt: number } | null = null;

  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /** Exchange the workspace's Vertex WIF config for an impersonated SA
   *  access token. The runtime injects the return value as GOOGLE_API_KEY
   *  into the container env at session-create. */
  async exchange(workspaceId: string, principalId: string, config: VertexWifConfig): Promise<string> {
    if (!config.workloadIdentityPool || !config.serviceAccountEmail || !config.audience || !config.issuerUrl) {
      throw new VertexWifExchangeError('invalid_config', 'vertex_wif config missing required fields');
    }

    const signer = await this.getSigner();
    if (!signer) {
      throw new VertexWifExchangeError('sign_failed', 'no active signing key in auth.jwt_keys');
    }

    // Hop 1 prep — mint assertion.
    let assertion: string;
    try {
      assertion = mintWifAssertion({
        privatePem: signer.privatePem,
        kid: signer.kid,
        issuer: config.issuerUrl,
        subject: workspaceId,
        audience: config.audience,
        workloadClaims: { workspace_id: workspaceId, principal_id: principalId },
        expiresIn: '5m',
      });
    } catch (err) {
      throw new VertexWifExchangeError(
        'sign_failed',
        `assertion sign failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Hop 1 — STS exchange.
    let federatedToken: string;
    try {
      const stsRes = await fetch(STS_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
          audience: config.audience,
          scope: CLOUD_PLATFORM_SCOPE,
          requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
          subjectToken: assertion,
          subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        }),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      });
      if (!stsRes.ok) {
        const body = await safeReadText(stsRes);
        throw new VertexWifExchangeError(
          'sts_rejected',
          `sts returned ${stsRes.status}: ${body.slice(0, 300)}`,
          stsRes.status,
        );
      }
      const stsJson = (await stsRes.json()) as { access_token?: string };
      if (!stsJson.access_token) {
        throw new VertexWifExchangeError('no_token_in_response', 'sts response missing access_token');
      }
      federatedToken = stsJson.access_token;
    } catch (err) {
      if (err instanceof VertexWifExchangeError) throw err;
      const name = err instanceof Error ? err.name : '';
      const why = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : (err instanceof Error ? err.message : String(err));
      throw new VertexWifExchangeError('provider_unreachable', `sts endpoint: ${why}`);
    }

    // Hop 2 — SA impersonation. Returns the access token the Vertex SDK
    // (or the runtime's container env) uses to call generateContent.
    try {
      const impUrl = `${IAM_CREDENTIALS_BASE}/${encodeURIComponent(config.serviceAccountEmail)}:generateAccessToken`;
      const impRes = await fetch(impUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${federatedToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ scope: [CLOUD_PLATFORM_SCOPE] }),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      });
      if (!impRes.ok) {
        const body = await safeReadText(impRes);
        throw new VertexWifExchangeError(
          'impersonation_failed',
          `iamcredentials returned ${impRes.status}: ${body.slice(0, 300)}`,
          impRes.status,
        );
      }
      const impJson = (await impRes.json()) as { accessToken?: string };
      if (!impJson.accessToken) {
        throw new VertexWifExchangeError('no_token_in_response', 'iamcredentials response missing accessToken');
      }
      return impJson.accessToken;
    } catch (err) {
      if (err instanceof VertexWifExchangeError) throw err;
      const name = err instanceof Error ? err.name : '';
      const why = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : (err instanceof Error ? err.message : String(err));
      throw new VertexWifExchangeError('provider_unreachable', `iamcredentials endpoint: ${why}`);
    }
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
