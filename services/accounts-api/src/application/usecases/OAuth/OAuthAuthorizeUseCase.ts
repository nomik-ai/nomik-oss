// OAuth Authorization-Code issuance for the browser_extension public client (BROWSER-EXTENSION-RELAY
// §5). The caller (controller) has already authenticated the user (aw_at cookie) — this use case only
// validates the OAuth request + mints a single-use, signed authorization code.
//
// The code is a self-contained signed envelope (mintState — HMAC, no DB row) carrying the user + PKCE
// challenge + redirect, plus a Redis nonce reserved for single-use. /token verifies the signature,
// consumes the nonce (replay → reject), and checks PKCE. No authorization_codes table needed.

import { mintState, reserveNonce, loadOAuthSecret } from '@nomik/platform';
import { getOAuthClient, isAllowedRedirect, scopesAllowed } from '@infrastructure/oauth/oauthClients';
import { isValidChallenge } from '@infrastructure/oauth/pkce';

export const OAUTH_STATE_SECRET_ENV = 'EXTENSION_OAUTH_STATE_SECRET';
const CODE_TTL_MS = 10 * 60 * 1000;

export interface AuthorizeInput {
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
}

/** The payload sealed into the authorization code. */
export interface AuthCodePayload {
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
}

export type AuthorizeResult =
  | { ok: true; code: string }
  | { ok: false; error: string; errorDescription: string };

export class OAuthAuthorizeUseCase {
  async execute(input: AuthorizeInput): Promise<AuthorizeResult> {
    const client = getOAuthClient(input.clientId);
    if (!client) return fail('unauthorized_client', 'unknown client_id');
    if (!isAllowedRedirect(client, input.redirectUri)) return fail('invalid_request', 'redirect_uri not allowed for this client');
    if (input.codeChallengeMethod !== 'S256' || !isValidChallenge(input.codeChallenge)) {
      return fail('invalid_request', 'a valid S256 code_challenge is required (plain is not supported)');
    }
    const scopes = input.scope ? input.scope.split(' ').filter(Boolean) : [];
    if (!scopesAllowed(client, scopes)) return fail('invalid_scope', 'requested scope is not permitted for this client');

    const secret = loadOAuthSecret(OAUTH_STATE_SECRET_ENV);
    const sealed = mintState<AuthCodePayload>(
      {
        userId: input.userId,
        clientId: input.clientId,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        scope: input.scope,
      },
      { secret, ttlMs: CODE_TTL_MS },
    );
    // Single-use enforcement: reserve the nonce now; /token's consumeNonce makes the code one-shot.
    await reserveNonce(sealed.payload.nonce, Math.ceil(CODE_TTL_MS / 1000));
    return { ok: true, code: sealed.token };
  }
}

function fail(error: string, errorDescription: string): AuthorizeResult {
  return { ok: false, error, errorDescription };
}
