// 🟢 APPLICATION LAYER — Begin a Google / GitHub OAuth flow (signin or link).
//
// One use case handles both `intent='signin'` (public LoginPage / RegisterPage
// click) and `intent='link'` (authed /settings/security click). They differ
// only in the state.userId field and the rate-limit bucket the controller
// picks; everything below the line is identical.
//
// Per WS-SSO-V1-GOOGLE-GITHUB.md §3.3 + §3.4.

import * as oidc from 'openid-client';
import { mintState, reserveNonce, loadOAuthSecret, type SignedState } from '@nomik/platform';
import type { ProviderKind, SSOProvider } from '@domain/sso/SSOProvider';
import { SSOError } from '@domain/sso/SSOProvider';
import type { SSOProviderRegistry } from '@infrastructure/sso/SSOProviderRegistry';
import type { SsoIntent, SsoStatePayload } from './SsoState';
import type { Logger } from 'winston';

export interface SsoStartFlowInput {
  intent: SsoIntent;
  provider: ProviderKind;
  /** Required iff intent='link' (the authed caller). */
  userId?: string;
  returnTo: string;
  /** Operator-configured allowlist of acceptable `returnTo` origins. */
  allowedReturnOrigins: readonly string[];
  /** Operator-configured base origin for the SSO callback path (the IdP
   *  must have THIS URL registered as a redirect_uri). */
  callbackBaseUrl: string;
}

export interface SsoStartFlowResult {
  /** 302 target. */
  authorizationUrl: string;
}

const NONCE_TTL_SECONDS = 300; // matches the state envelope TTL

export class SsoStartFlowUseCase {
  constructor(
    private readonly registry: SSOProviderRegistry,
    private readonly logger: Logger,
  ) {}

  async execute(input: SsoStartFlowInput): Promise<SsoStartFlowResult> {
    // 1. Resolve + validate provider.
    const provider: SSOProvider = this.registry.get(input.provider);

    // 2. Validate return_to origin (defense vs open-redirect).
    if (!isAllowedOrigin(input.returnTo, input.allowedReturnOrigins)) {
      throw new SSOError(
        'INVALID_RETURN_TO',
        `return_to origin not in allowlist: ${input.returnTo}`,
      );
    }

    // 3. Mint PKCE verifier + OIDC nonce. Both ride INSIDE the sealed state
    //    envelope — no browser storage required.
    const pkceVerifier = oidc.randomPKCECodeVerifier();
    const pkceChallenge = await oidc.calculatePKCECodeChallenge(pkceVerifier);
    const oidcNonce =
      provider.mode === 'oidc' ? oidc.randomNonce() : undefined;

    // 4. Build state payload + sign envelope.
    const payload: SsoStatePayload = {
      intent: input.intent,
      provider: input.provider,
      returnTo: input.returnTo,
      pkceVerifier,
      ...(oidcNonce ? { oidcNonce } : {}),
      ...(input.intent === 'link' && input.userId ? { userId: input.userId } : {}),
    };
    const secret = loadOAuthSecret('SSO_OAUTH_STATE_SECRET');
    const signed: SignedState<SsoStatePayload> = mintState(payload, {
      secret,
      ttlMs: NONCE_TTL_SECONDS * 1000,
    });

    // 5. Single-use reservation in Redis. If the store is unreachable,
    //    reserveNonce throws STATE_STORE_UNAVAILABLE — controller fails-CLOSED
    //    per spec §9. We don't catch here.
    await reserveNonce(signed.payload.nonce, NONCE_TTL_SECONDS);

    // 6. Hand off to provider for the authorize URL.
    const redirectUri = buildCallbackUri(input.callbackBaseUrl, input.provider);
    const authorizationUrl = await provider.buildAuthorizationUrl({
      state: signed.token,
      pkceChallenge,
      nonce: oidcNonce,
      redirectUri,
    });

    this.logger.info('sso.start', {
      provider: input.provider,
      intent: input.intent,
      nonce: signed.payload.nonce.slice(0, 6) + '…', // truncated for log hygiene
    });
    return { authorizationUrl };
  }
}

/** Strict origin equality check — no string prefix, no wildcard support. */
export function isAllowedOrigin(returnTo: string, allowed: readonly string[]): boolean {
  if (!returnTo || allowed.length === 0) return false;
  let target: URL;
  try {
    target = new URL(returnTo);
  } catch {
    return false;
  }
  return allowed.some((a) => {
    try {
      return new URL(a).origin === target.origin;
    } catch {
      return false;
    }
  });
}

export function buildCallbackUri(baseUrl: string, provider: ProviderKind): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return `${trimmed}/v1/auth/sso/${provider}/callback`;
}
