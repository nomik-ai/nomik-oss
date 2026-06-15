// OAuth token endpoint for the browser_extension public client (BROWSER-EXTENSION-RELAY §5).
// grant_type=authorization_code: verify the signed code, consume its nonce (single-use), match the
// client + redirect_uri, verify PKCE, then mint the SAME access+refresh pair the rest of accounts-api
// issues (reuses JwtTokenService.generateTokenPair — no second token minter).
// grant_type=refresh_token: delegate to the SAME rotation machinery as /v1/auth/refresh
// (JwtTokenService.refreshTokens — rotation, reuse-detection, family-kill). Without this grant the
// extension's silent refresh dies at its first 30m token expiry and the device path goes dark.

import { verifyState, consumeNonce, loadOAuthSecret } from '@nomik/platform';
import { getOAuthClient, EXTENSION_OAUTH_CLIENT_ID } from '@infrastructure/oauth/oauthClients';
import { verifyPkce } from '@infrastructure/oauth/pkce';
import type { UserRepository } from '@domain/repositories/UserRepository';
import type { TokenService } from '@infrastructure/services/JwtTokenService';
import { type AuthCodePayload, OAUTH_STATE_SECRET_ENV } from './OAuthAuthorizeUseCase';

export interface TokenInput {
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
}

export interface RefreshGrantInput {
  refreshToken: string;
  clientId: string;
  deviceInfo?: { ipAddress?: string; userAgent?: string; deviceFingerprint?: string };
}

export type TokenResult =
  | { ok: true; accessToken: string; refreshToken: string; expiresIn: number }
  | { ok: false; error: string; errorDescription: string };

export class OAuthTokenUseCase {
  constructor(
    private readonly users: UserRepository,
    private readonly jwt: TokenService,
  ) {}

  async execute(input: TokenInput): Promise<TokenResult> {
    const client = getOAuthClient(input.clientId);
    if (!client) return fail('invalid_client', 'unknown client_id');

    const secret = loadOAuthSecret(OAUTH_STATE_SECRET_ENV);
    const payload = verifyState<AuthCodePayload>(input.code, { secret });
    if (!payload) return fail('invalid_grant', 'authorization code is invalid or expired');

    // Single-use: the FIRST exchange consumes the nonce; any replay misses it.
    const fresh = await consumeNonce(payload.nonce);
    if (!fresh) return fail('invalid_grant', 'authorization code already used');

    if (payload.clientId !== input.clientId) return fail('invalid_grant', 'client_id mismatch');
    if (payload.redirectUri !== input.redirectUri) return fail('invalid_grant', 'redirect_uri mismatch');
    if (!verifyPkce(input.codeVerifier, payload.codeChallenge, 'S256')) {
      return fail('invalid_grant', 'PKCE verification failed');
    }

    const user = await this.users.findById(payload.userId);
    if (!user || user.isActive === false) return fail('invalid_grant', 'user is no longer active');

    // Stamp the session with the PUBLIC client's id (RFC 9700 client-binding):
    // the refresh family is now pinned to this client, so the resulting RT can
    // only ever be rotated back through the OAuth refresh_token grant by the same
    // client — never via the web-cookie /refresh endpoint.
    const pair = await this.jwt.generateTokenPair(user, input.clientId);
    return {
      ok: true,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      expiresIn: Math.floor(pair.expiresIn / 1000), // ms → seconds (OAuth expires_in is seconds)
    };
  }

  /** Mint an extension token pair for an ALREADY-AUTHENTICATED user (the web app's session cookie is
   *  the proof — see OAuthController.extensionSession). This is the auto-sign-in path: the user is
   *  signed into Nomik in the browser, so the first-party web app mints the extension a session and
   *  hands it over — no popup, no launchWebAuthFlow (which can't see the profile's cookies anyway). */
  async mintForUser(userId: string): Promise<TokenResult> {
    const user = await this.users.findById(userId);
    if (!user || user.isActive === false) return fail('invalid_grant', 'user is no longer active');
    // Stamp the extension's registered client id (RFC 9700 client-binding) — the resulting refresh
    // family is pinned to 'browser_extension', so the extension rotates it ONLY via refreshGrant, the
    // same binding the authorization_code path applies. Without the stamp a web-cookie /refresh could
    // rotate this session (the cross-client gap migration 020 closed).
    const pair = await this.jwt.generateTokenPair(user, EXTENSION_OAUTH_CLIENT_ID);
    return {
      ok: true,
      accessToken: pair.accessToken,
      refreshToken: pair.refreshToken,
      expiresIn: Math.floor(pair.expiresIn / 1000),
    };
  }

  // grant_type=refresh_token (RFC 6749 §6) for the browser_extension public client.
  //
  // The extension was granted `offline_access` at /authorize, so it gets a long-
  // lived refresh token and rotates it here to keep its access token fresh. We
  // delegate the actual rotation to JwtTokenService.refreshTokens — the SAME
  // rotation/reuse-detection/denylist/absolute-expiry machinery the cookie flow
  // uses (RFC 9700): it revokes the presented RT as a rotation, issues a fresh
  // access+refresh pair in the same family, and fans the old jti to the shared
  // Redis denylist. We do NOT mint a parallel token path.
  //
  // Client binding enforced two ways: (1) the grant is only available to a
  // REGISTERED public client that holds `offline_access`; (2) HARD binding —
  // refreshTokens is passed this client's id and rejects (revoking the family,
  // same as reuse) any refresh whose session was minted by a different client.
  // The session's client_id stamp (migration 020) closes the prior gap where an
  // extension RT and a web-cookie RT were interchangeable at the rotation layer.
  async refreshGrant(input: RefreshGrantInput): Promise<TokenResult> {
    const client = getOAuthClient(input.clientId);
    if (!client) return fail('invalid_client', 'unknown client_id');
    if (!client.scopes.includes('offline_access')) {
      return fail('unauthorized_client', 'client is not permitted the refresh_token grant');
    }
    if (!input.refreshToken) return fail('invalid_request', 'refresh_token is required');

    try {
      // Present this client's id: the session must be bound to it (RFC 9700).
      const pair = await this.jwt.refreshTokens(input.refreshToken, input.clientId, input.deviceInfo ?? {});
      return {
        ok: true,
        accessToken: pair.accessToken,
        refreshToken: pair.refreshToken,
        expiresIn: Math.floor(pair.expiresIn / 1000), // ms → seconds
      };
    } catch {
      // refreshTokens throws on unknown / revoked / expired / reuse-detected /
      // inactive-account. Per RFC 6749 §5.2 that's an invalid_grant — never leak
      // which of those it was (no oracle).
      return fail('invalid_grant', 'refresh token is invalid, expired, or has been revoked');
    }
  }
}

function fail(error: string, errorDescription: string): TokenResult {
  return { ok: false, error, errorDescription };
}
