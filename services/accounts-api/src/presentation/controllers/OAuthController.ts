// 🔴 PRESENTATION — OAuth 2.0 Authorization Code + PKCE endpoints for the browser_extension client
// (BROWSER-EXTENSION-RELAY §5). GET /authorize is guarded by authMiddleware (the user must already be
// signed in via the aw_at cookie); POST /token is public (the PKCE verifier is the proof of possession).
//
// MOUNT (deferred — accounts-api server.ts/Container.ts are concurrently locked):
//   const oauth = new OAuthController(new OAuthAuthorizeUseCase(),
//     new OAuthTokenUseCase(userRepository, jwtTokenService));
//   this.app.use('/v1/auth/oauth', createOAuthRoutes(oauth, authMiddleware));

import type { Request, Response } from 'express';
import type { OAuthAuthorizeUseCase } from '@application/usecases/OAuth/OAuthAuthorizeUseCase';
import type { OAuthTokenUseCase } from '@application/usecases/OAuth/OAuthTokenUseCase';
import { getOAuthClient, isAllowedRedirect } from '@infrastructure/oauth/oauthClients';

interface AuthedRequest extends Request {
  tokenData?: { userId?: string };
}

export class OAuthController {
  constructor(
    private readonly authorizeUseCase: OAuthAuthorizeUseCase,
    private readonly tokenUseCase: OAuthTokenUseCase,
  ) {}

  // GET /v1/auth/oauth/authorize — authenticated. Issues a code and 302s back to redirect_uri.
  async authorize(req: Request, res: Response): Promise<void> {
    const userId = (req as AuthedRequest).tokenData?.userId;
    if (!userId) {
      res.status(401).json({ error: 'login_required', error_description: 'sign in to Nomik first' });
      return;
    }
    const q = req.query as Record<string, string | undefined>;
    const redirectUri = q.redirect_uri ?? '';
    const state = q.state ?? '';

    // OPEN-REDIRECT GUARD: validate client_id + redirect_uri against the
    // registered allowlist BEFORE any error path can 302 to redirect_uri.
    // An unknown client or a redirect_uri the client doesn't own is an
    // open-redirect primitive — those errors render a LOCAL 400 and never
    // bounce to the attacker-supplied URL. Only once the redirect_uri has
    // passed the allowlist do we treat it as a safe error sink.
    const client = getOAuthClient(q.client_id ?? '');
    if (!client) {
      res.status(400).json({ error: 'unauthorized_client', error_description: 'unknown client_id' });
      return;
    }
    if (!isAllowedRedirect(client, redirectUri)) {
      res.status(400).json({ error: 'invalid_request', error_description: 'redirect_uri not allowed for this client' });
      return;
    }

    if (q.response_type !== 'code') {
      this.redirectError(res, redirectUri, state, 'unsupported_response_type', 'only response_type=code is supported');
      return;
    }
    const result = await this.authorizeUseCase.execute({
      userId,
      clientId: q.client_id ?? '',
      redirectUri,
      codeChallenge: q.code_challenge ?? '',
      codeChallengeMethod: q.code_challenge_method ?? '',
      scope: q.scope ?? '',
    });
    if (!result.ok) {
      this.redirectError(res, redirectUri, state, result.error, result.errorDescription);
      return;
    }
    const sep = redirectUri.includes('?') ? '&' : '?';
    res.redirect(`${redirectUri}${sep}code=${encodeURIComponent(result.code)}${state ? `&state=${encodeURIComponent(state)}` : ''}`);
  }

  // POST /v1/auth/oauth/extension-session — AUTHENTICATED (aw_at cookie). Mints an extension token
  // pair for the current user so the Nomik Bridge extension can sign in SILENTLY off the web session
  // (the web app fetches this and relays the tokens to the extension). First-party only: the aw_at
  // cookie is SameSite=Lax (no cross-site CSRF send) and CORS blocks a cross-origin read of the body.
  async extensionSession(req: Request, res: Response): Promise<void> {
    const userId = (req as AuthedRequest).tokenData?.userId;
    res.setHeader('Cache-Control', 'no-store');
    if (!userId) {
      res.status(401).json({ error: 'login_required', error_description: 'sign in to Nomik first' });
      return;
    }
    const result = await this.tokenUseCase.mintForUser(userId);
    if (!result.ok) {
      res.status(400).json({ error: result.error, error_description: result.errorDescription });
      return;
    }
    res.json({
      access_token: result.accessToken,
      refresh_token: result.refreshToken,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
    });
  }

  // POST /v1/auth/oauth/token — public. Exchanges an authorization code (+PKCE verifier) for tokens.
  async token(req: Request, res: Response): Promise<void> {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    // grant_type=refresh_token — the extension rotates its offline_access RT
    // (RFC 6749 §6). Delegates to OAuthTokenUseCase.refreshGrant, which reuses
    // JwtTokenService.refreshTokens (rotation + reuse-detection + denylist +
    // absolute-expiry — no parallel token path) and enforces client-binding: the
    // session's client_id stamp must match this client (auth.sessions.client_id,
    // migration 020) or the family is revoked.
    if (b.grant_type === 'refresh_token') {
      const refresh = await this.tokenUseCase.refreshGrant({
        refreshToken: b.refresh_token ?? '',
        clientId: b.client_id ?? '',
        deviceInfo: {
          ipAddress: req.ip,
          userAgent: req.get('User-Agent'),
          deviceFingerprint: req.get('X-Device-Fingerprint'),
        },
      });
      if (!refresh.ok) {
        res.status(400).json({ error: refresh.error, error_description: refresh.errorDescription });
        return;
      }
      res.json({
        access_token: refresh.accessToken,
        refresh_token: refresh.refreshToken,
        token_type: 'Bearer',
        expires_in: refresh.expiresIn,
      });
      return;
    }

    // Only authorization_code reaches here — refresh_token returned above. An
    // unknown grant_type is rejected (the refresh_token leg is allowed because
    // it is fully handled in the early branch).
    if (b.grant_type !== 'authorization_code') {
      res.status(400).json({ error: 'unsupported_grant_type', error_description: 'only authorization_code and refresh_token are supported' });
      return;
    }
    const result = await this.tokenUseCase.execute({
      code: b.code ?? '',
      codeVerifier: b.code_verifier ?? '',
      clientId: b.client_id ?? '',
      redirectUri: b.redirect_uri ?? '',
    });
    if (!result.ok) {
      res.status(400).json({ error: result.error, error_description: result.errorDescription });
      return;
    }
    res.json({
      access_token: result.accessToken,
      refresh_token: result.refreshToken,
      token_type: 'Bearer',
      expires_in: result.expiresIn,
    });
  }

  // INVARIANT: only ever called after `authorize` has validated redirectUri
  // against the client allowlist (isAllowedRedirect). Callers MUST NOT invoke
  // this with an unvalidated redirect_uri — that would reintroduce the
  // open-redirect. Defence-in-depth: a falsy redirectUri still renders local.
  private redirectError(res: Response, redirectUri: string, state: string, error: string, description: string): void {
    if (!redirectUri) {
      res.status(400).json({ error, error_description: description });
      return;
    }
    const sep = redirectUri.includes('?') ? '&' : '?';
    res.redirect(`${redirectUri}${sep}error=${encodeURIComponent(error)}&error_description=${encodeURIComponent(description)}${state ? `&state=${encodeURIComponent(state)}` : ''}`);
  }
}
