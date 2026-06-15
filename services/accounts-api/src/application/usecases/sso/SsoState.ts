// 🟢 APPLICATION LAYER — SSO state envelope shape + helpers.
//
// One sealed envelope rides the wire to the IdP and back. Wire format is
// owned by `@nomik/platform/oauth/state`; the **payload shape** here is
// owned by accounts-api. Per WS-SSO-V1-GOOGLE-GITHUB.md §3.4.

import type { ProviderKind } from '@domain/sso/SSOProvider';

export type SsoIntent = 'signin' | 'link';

/** Payload sealed inside the OAuth `state` parameter. The PKCE verifier
 *  rides INSIDE the envelope (not in browser storage) because the start
 *  flow is a top-level navigation — there's no JS-readable storage that
 *  reliably survives the IdP round-trip across browser vendors. */
export interface SsoStatePayload {
  intent: SsoIntent;
  provider: ProviderKind;
  /** Present iff intent='link' — defense-in-depth check vs req.principal on
   *  the callback so a leaked link-state can't sign someone else in. */
  userId?: string;
  /** Origin-validated return URL the FE lands on after the cookies are set. */
  returnTo: string;
  /** OAuth 2.1 / RFC 7636 — 32 random bytes b64u-encoded, sealed here so the
   *  callback can present it at token exchange. */
  pkceVerifier: string;
  /** OIDC nonce (Google id_token verification). Omitted for OAuth2-only
   *  providers (GitHub). */
  oidcNonce?: string;
}
