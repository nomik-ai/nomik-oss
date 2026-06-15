// 🔵 DOMAIN LAYER — SSO provider abstraction.
// Implementations live in src/infrastructure/sso/providers/.
// Per docs/specs/WS-SSO-V1-GOOGLE-GITHUB.md §3.1.

export type ProviderKind = 'google' | 'github';

/** Identity returned by an IdP for a single sign-in. The provider is
 *  responsible for verifying the IdP's signature / userinfo response BEFORE
 *  constructing this object — callers can trust every field. */
export interface IdPIdentity {
  /** Stable IdP user id: OIDC `sub` (Google) | numeric user id stringified (GitHub). */
  providerSubject: string;
  /** Canonical email reported by the IdP, or null if the IdP did not expose one. */
  email: string | null;
  /** True iff the IdP itself certifies that the email is verified. The
   *  callback enforces this for auto-link / signup per D-SSO-V1-4. */
  emailVerifiedByIdP: boolean;
  displayName: string | null;
  avatarUrl: string | null;
  /** Raw claims for audit storage (external_identities.raw_claims). Never
   *  exposed on /v1/auth/sso/identities or any export endpoint. Must not
   *  contain IdP access/refresh tokens — providers strip those before
   *  constructing the identity. */
  rawClaims: Record<string, unknown>;
}

export interface BuildAuthorizationUrlInput {
  /** Already HMAC-signed envelope (round-trips to the IdP unchanged). */
  state: string;
  /** PKCE S256 code_challenge derived from the verifier sealed inside `state`. */
  pkceChallenge: string;
  /** OIDC nonce (Google id_token verification). Providers without an
   *  id_token (GitHub OAuth 2.0) ignore this. */
  nonce?: string;
  /** Exact-match redirect URI registered with the IdP. Built by the
   *  controller from SSO_CALLBACK_BASE_URL + the callback path. */
  redirectUri: string;
}

export interface HandleCallbackInput {
  /** The IdP-returned authorization code. */
  code: string;
  /** Must match what was used at /start (exact-match check at the IdP). */
  redirectUri: string;
  /** The PKCE verifier sealed inside the state envelope. The provider sends
   *  this to the token endpoint to prove it owns the original /start call. */
  pkceVerifier: string;
  /** Expected OIDC nonce; the provider verifies the id_token claim matches.
   *  Providers without an id_token ignore this. */
  expectedNonce?: string;
  /** The full callback URL the browser hit (including every query parameter
   *  the IdP echoed — code, state, iss, scope, etc.). Required because
   *  openid-client v6 enforces RFC 9207 `iss` validation when the IdP's
   *  discovery advertises `authorization_response_iss_parameter_supported`.
   *  Stripping the URL down to just `?code=…` makes that check fail. */
  fullCallbackUrl: URL;
  /** The signed state envelope echoed back by the IdP. We verify the HMAC
   *  ourselves before constructing this input, so the provider passes it to
   *  openid-client as `expectedState` to satisfy v6's state-presence rule. */
  expectedState: string;
}

/** A `SSOProvider` translates between the Nomik SSO controller and a
 *  third-party IdP. v1 ships google + github; v2/v3 add microsoft/apple/saml/oidc
 *  by adding a new implementation behind the same interface. */
export interface SSOProvider {
  readonly kind: ProviderKind;
  /** 'oidc' provides an id_token (Google); 'oauth2' relies on a separate
   *  userinfo round-trip (GitHub). */
  readonly mode: 'oidc' | 'oauth2';
  /** OAuth scopes requested at /start. Provider-defined defaults are sensible
   *  for sign-in. Exposed for audit logs / config introspection. */
  readonly scopes: readonly string[];
  /** Human-readable label rendered by console-web `<ProviderRow />`. */
  readonly displayName: string;

  buildAuthorizationUrl(input: BuildAuthorizationUrlInput): Promise<string>;

  /** Exchange the code + PKCE verifier for a verified IdPIdentity. Throws
   *  `SSOError` with a stable code on any failure (token exchange refused,
   *  id_token signature/nonce mismatch, userinfo error). The callback path
   *  catches `SSOError` and surfaces the code on the redirect. */
  handleCallback(input: HandleCallbackInput): Promise<IdPIdentity>;
}

export type SSOErrorCode =
  | 'OAUTH_PROVIDER_ERROR'
  | 'OAUTH_STATE_INVALID'
  | 'IDP_EMAIL_UNVERIFIED'
  | 'EMAIL_REQUIRES_PASSWORD_LINK'
  | 'PROVIDER_NOT_ENABLED'
  | 'PROVIDER_ALREADY_LINKED'
  | 'STATE_STORE_UNAVAILABLE'
  | 'INVALID_RETURN_TO'
  | 'LAST_AUTH_METHOD';

/** Domain-level SSO error. The controller maps `code` to HTTP status +
 *  emits the redirect or 4xx/5xx response. */
export class SSOError extends Error {
  constructor(
    public readonly code: SSOErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'SSOError';
  }
}
