// 🟡 INFRASTRUCTURE LAYER — Google OIDC provider (PKCE S256 + Discovery).
//
// Uses openid-client v6 (Discovery + PKCE + id_token signature/nonce
// verification all built-in). The IdP access_token is discarded immediately
// after token exchange — Google's id_token already carries every claim we
// need (sub, email, email_verified, name, picture). No userinfo round-trip,
// no token storage (D-SSO-V1-7).

import * as oidc from 'openid-client';
import type {
  BuildAuthorizationUrlInput,
  HandleCallbackInput,
  IdPIdentity,
  SSOProvider,
} from '@domain/sso/SSOProvider';
import { SSOError } from '@domain/sso/SSOProvider';

const GOOGLE_ISSUER_URL = new URL('https://accounts.google.com');
const SCOPES = ['openid', 'email', 'profile'] as const;

export class GoogleSSOProvider implements SSOProvider {
  public readonly kind = 'google' as const;
  public readonly mode = 'oidc' as const;
  public readonly scopes = SCOPES;
  public readonly displayName = 'Google';

  private cachedConfig: oidc.Configuration | null = null;

  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
  ) {}

  /** Lazy discovery — fetched on first /start call after server boot, then
   *  reused. openid-client refreshes JWKS on `kid` miss automatically. */
  private async getConfig(): Promise<oidc.Configuration> {
    if (this.cachedConfig) return this.cachedConfig;
    try {
      this.cachedConfig = await oidc.discovery(
        GOOGLE_ISSUER_URL,
        this.clientId,
        this.clientSecret,
      );
      return this.cachedConfig;
    } catch (err) {
      throw new SSOError('OAUTH_PROVIDER_ERROR', 'Google OIDC discovery failed', err);
    }
  }

  async buildAuthorizationUrl(input: BuildAuthorizationUrlInput): Promise<string> {
    const config = await this.getConfig();
    try {
      const url = oidc.buildAuthorizationUrl(config, {
        redirect_uri: input.redirectUri,
        scope: SCOPES.join(' '),
        state: input.state,
        code_challenge: input.pkceChallenge,
        code_challenge_method: 'S256',
        ...(input.nonce ? { nonce: input.nonce } : {}),
        // prompt=select_account — without it, returning users land directly
        // on Google's "Continue as <name>" auto-screen which feels broken if
        // the user wanted to choose a different Google identity. Adds one
        // extra confirmation click for first-timers; net UX win.
        prompt: 'select_account',
        // Standard "no offline_access" — we never store IdP refresh tokens.
        access_type: 'online',
      });
      return url.toString();
    } catch (err) {
      throw new SSOError('OAUTH_PROVIDER_ERROR', 'Google authorize URL build failed', err);
    }
  }

  async handleCallback(input: HandleCallbackInput): Promise<IdPIdentity> {
    const config = await this.getConfig();
    // Hand openid-client the FULL callback URL — including state, iss, scope,
    // etc. — so RFC 9207 issuer validation passes for IdPs that advertise
    // `authorization_response_iss_parameter_supported: true` (Google does).
    // Our HMAC-state verification already happened upstream; we still pass
    // `expectedState` so openid-client v6's "unexpected state" guard is
    // satisfied (it refuses to run if state is present in the URL but no
    // expectedState is given).
    let tokens: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;
    try {
      tokens = await oidc.authorizationCodeGrant(config, input.fullCallbackUrl, {
        pkceCodeVerifier: input.pkceVerifier,
        expectedState: input.expectedState,
        ...(input.expectedNonce ? { expectedNonce: input.expectedNonce } : {}),
        idTokenExpected: true,
      });
    } catch (err: any) {
      // openid-client v6 wraps token-endpoint failures in a generic
      // "invalid response encountered" — surface the actual OAuth2 error
      // code + description (or the cause chain) so the log is actionable.
      const cause = err?.cause;
      const oauthError =
        err?.error ?? cause?.error ?? err?.response?.body?.error ?? cause?.response?.body?.error;
      const oauthDesc =
        err?.error_description ??
        cause?.error_description ??
        err?.response?.body?.error_description ??
        cause?.response?.body?.error_description;
      const causeMsg = cause?.message;
      const detail = oauthError
        ? `${oauthError}${oauthDesc ? ` — ${oauthDesc}` : ''}`
        : (causeMsg ?? err?.message ?? 'unknown error');
      throw new SSOError(
        'OAUTH_PROVIDER_ERROR',
        `Google token exchange failed: ${detail}`,
        err,
      );
    }

    const claims = tokens.claims();
    if (!claims) {
      throw new SSOError('OAUTH_PROVIDER_ERROR', 'Google id_token claims missing');
    }
    const sub = typeof claims.sub === 'string' ? claims.sub : null;
    if (!sub) {
      throw new SSOError('OAUTH_PROVIDER_ERROR', 'Google id_token missing sub claim');
    }
    const email = typeof claims.email === 'string' ? claims.email : null;
    // Google emits a boolean (sometimes "true"/"false" string on legacy
    // domains — coerce both to bool).
    const emailVerifiedRaw = (claims as any).email_verified;
    const emailVerifiedByIdP =
      emailVerifiedRaw === true || emailVerifiedRaw === 'true';
    const displayName = typeof (claims as any).name === 'string' ? (claims as any).name : null;
    const avatarUrl =
      typeof (claims as any).picture === 'string' ? (claims as any).picture : null;

    // Strip anything resembling an IdP token before persistence. We don't
    // store access_token / refresh_token / id_token here — only id_token
    // claims, which are PII (sub/email/name/picture) but not credentials.
    const safeClaims: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(claims)) {
      if (/token|secret|password/i.test(k)) continue;
      safeClaims[k] = v;
    }

    return {
      providerSubject: sub,
      email,
      emailVerifiedByIdP,
      displayName,
      avatarUrl,
      rawClaims: safeClaims,
    };
  }
}
