// 🔴 PRESENTATION LAYER — SSO controller (HTTP plumbing only).
//
// Maps the 6 SSO endpoints to the use cases and translates SSOError /
// PROVIDER_NOT_ENABLED / state-store-down into the appropriate redirect
// or 4xx/5xx envelope. Cookie writing uses the SAME `setSessionCookies`
// helper as /login — corollary D-SSO-V1-9. NO tokens in URL.

import { Request, Response } from 'express';
import { ApiResponse } from '@nomik/platform';
import { setSessionCookies } from '@presentation/http/sessionCookies';
import { SSOError } from '@domain/sso/SSOProvider';
import type { ProviderKind } from '@domain/sso/SSOProvider';
import type { SSOProviderRegistry } from '@infrastructure/sso/SSOProviderRegistry';
import type { SsoStartFlowUseCase } from '@application/usecases/sso/SsoStartFlowUseCase';
import type { SsoHandleCallbackUseCase } from '@application/usecases/sso/SsoHandleCallbackUseCase';
import type {
  ListIdentitiesUseCase,
  UnlinkIdentityUseCase,
} from '@application/usecases/sso/SsoIdentitiesUseCase';
import type { UserId } from '@domain/entities/User';
import type { ExternalIdentityId } from '@domain/entities/ExternalIdentity';
import type { Logger } from 'winston';

export interface SsoControllerConfig {
  /** Comma-separated list of acceptable return_to origins. */
  allowedReturnOrigins: readonly string[];
  /** Default return URL when caller omits `return_to`. */
  defaultReturnUrl: string;
  /** Public origin of the accounts-api itself (used to build redirect_uri). */
  callbackBaseUrl: string;
  /** Where the FE renders SSO-specific errors. Origin should also be in
   *  allowedReturnOrigins (we still echo there on error). */
  errorPageUrl: string;
}

type AuthedReq = Request & { tokenData?: { userId: string } };

const CODE_TO_STATUS: Record<string, number> = {
  PROVIDER_NOT_ENABLED: 404,
  INVALID_RETURN_TO: 400,
  OAUTH_STATE_INVALID: 400,
  OAUTH_PROVIDER_ERROR: 502,
  IDP_EMAIL_UNVERIFIED: 403,
  EMAIL_REQUIRES_PASSWORD_LINK: 409,
  PROVIDER_ALREADY_LINKED: 409,
  LAST_AUTH_METHOD: 409,
  STATE_STORE_UNAVAILABLE: 503,
};

export class SsoController {
  constructor(
    private readonly registry: SSOProviderRegistry,
    private readonly startFlow: SsoStartFlowUseCase,
    private readonly handleCallback: SsoHandleCallbackUseCase,
    private readonly listIdentities: ListIdentitiesUseCase,
    private readonly unlinkIdentity: UnlinkIdentityUseCase,
    private readonly config: SsoControllerConfig,
    private readonly logger: Logger,
  ) {
    this.providers = this.providers.bind(this);
    this.start = this.start.bind(this);
    this.callback = this.callback.bind(this);
    this.linkStart = this.linkStart.bind(this);
    this.identities = this.identities.bind(this);
    this.unlink = this.unlink.bind(this);
  }

  // GET /v1/auth/sso/providers
  async providers(_req: Request, res: Response): Promise<void> {
    const providers = this.registry.list().map((p) => ({
      kind: p.kind,
      displayName: p.displayName,
      mode: p.mode,
    }));
    res.json(ApiResponse.success({ providers }));
  }

  // GET /v1/auth/sso/:kind/start
  async start(req: Request, res: Response): Promise<void> {
    const provider = parseProviderKind(req.params.kind);
    if (!provider) return this.errorRedirect(res, 'PROVIDER_NOT_ENABLED', null);
    const returnTo = pickReturnTo(req.query.return_to, this.config.defaultReturnUrl);
    try {
      const { authorizationUrl } = await this.startFlow.execute({
        intent: 'signin',
        provider,
        returnTo,
        allowedReturnOrigins: this.config.allowedReturnOrigins,
        callbackBaseUrl: this.config.callbackBaseUrl,
      });
      res.redirect(302, authorizationUrl);
    } catch (err) {
      this.handleStartError(res, err, returnTo);
    }
  }

  // POST /v1/auth/sso/:kind/link/start  (authed)
  async linkStart(req: AuthedReq, res: Response): Promise<void> {
    const userId = req.tokenData?.userId;
    if (!userId) {
      respondProblem(res, 401, ApiResponse.authenticationProblem(req.originalUrl));
      return;
    }
    const provider = parseProviderKind(req.params.kind);
    if (!provider) {
      respondProblem(
        res,
        404,
        ApiResponse.notFoundProblem('Provider', String(req.params.kind), req.originalUrl),
      );
      return;
    }
    const returnTo = pickReturnTo(req.body?.return_to ?? req.query.return_to, `${this.config.defaultReturnUrl}/settings/security`);
    try {
      const { authorizationUrl } = await this.startFlow.execute({
        intent: 'link',
        provider,
        userId,
        returnTo,
        allowedReturnOrigins: this.config.allowedReturnOrigins,
        callbackBaseUrl: this.config.callbackBaseUrl,
      });
      res.json(ApiResponse.success({ authorizationUrl }));
    } catch (err) {
      this.handleHttpError(res, err, req.originalUrl);
    }
  }

  // GET /v1/auth/sso/:kind/callback
  async callback(req: Request, res: Response): Promise<void> {
    const provider = parseProviderKind(req.params.kind);
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const idpError = typeof req.query.error === 'string' ? req.query.error : null;

    if (!provider) return this.errorRedirect(res, 'PROVIDER_NOT_ENABLED', null);

    // User cancelled at the IdP — friendly bounce-back with a sso_error
    // query for the FE to render a toast.
    if (idpError === 'access_denied') {
      const returnTo = this.config.defaultReturnUrl;
      const url = appendQuery(returnTo, 'sso_error', 'access_denied');
      res.redirect(302, url);
      return;
    }
    if (idpError) {
      this.logger.warn('sso.callback.idp_error', { provider, idpError });
      return this.errorRedirect(res, 'OAUTH_PROVIDER_ERROR', null);
    }
    if (!state || !code) {
      return this.errorRedirect(res, 'OAUTH_STATE_INVALID', null);
    }

    // Reconstruct the URL the browser actually hit. Express's `req.originalUrl`
    // is just the path+query; combine with the configured callbackBaseUrl
    // origin so openid-client gets a proper absolute URL with every IdP-echoed
    // query parameter (state, iss, scope, …) intact.
    const fullCallbackUrl = new URL(
      req.originalUrl,
      this.config.callbackBaseUrl,
    );
    try {
      const result = await this.handleCallback.execute({
        provider,
        state,
        code,
        fullCallbackUrl,
        callbackBaseUrl: this.config.callbackBaseUrl,
        deviceInfo: {
          ipAddress: requestIp(req),
          userAgent: req.headers['user-agent'] ?? undefined,
        },
        authedUserId: null, // public callback; link flows hit this same path with intent='link' inside state
      });
      // BFF cookies — no token in URL.
      setSessionCookies(res, result.accessToken, result.refreshToken);
      res.redirect(302, result.returnTo);
    } catch (err) {
      if (err instanceof SSOError) {
        this.logger.warn('sso.callback.error', { provider, code: err.code, message: err.message });
        return this.errorRedirect(res, err.code, null);
      }
      this.logger.error('sso.callback.crash', { provider, error: (err as any)?.message });
      return this.errorRedirect(res, 'OAUTH_PROVIDER_ERROR', null);
    }
  }

  // GET /v1/auth/sso/identities  (authed)
  async identities(req: AuthedReq, res: Response): Promise<void> {
    const userId = req.tokenData?.userId;
    if (!userId) {
      respondProblem(res, 401, ApiResponse.authenticationProblem(req.originalUrl));
      return;
    }
    const list = await this.listIdentities.execute(userId as UserId);
    res.json(ApiResponse.success({ identities: list.map((i) => i.toPublic()) }));
  }

  // DELETE /v1/auth/sso/identities/:id  (authed)
  async unlink(req: AuthedReq, res: Response): Promise<void> {
    const userId = req.tokenData?.userId;
    if (!userId) {
      respondProblem(res, 401, ApiResponse.authenticationProblem(req.originalUrl));
      return;
    }
    try {
      await this.unlinkIdentity.execute({
        userId: userId as UserId,
        identityId: req.params.id as ExternalIdentityId,
        ipAddress: requestIp(req),
        userAgent: req.headers['user-agent'] ?? undefined,
      });
      res.status(204).end();
    } catch (err) {
      this.handleHttpError(res, err, req.originalUrl);
    }
  }

  private handleStartError(res: Response, err: unknown, _returnTo: string): void {
    if (err instanceof SSOError) {
      return this.errorRedirect(res, err.code, null);
    }
    this.logger.error('sso.start.crash', { error: (err as any)?.message });
    this.errorRedirect(res, 'OAUTH_PROVIDER_ERROR', null);
  }

  private handleHttpError(res: Response, err: unknown, instance: string): void {
    if (err instanceof SSOError) {
      const status = CODE_TO_STATUS[err.code] ?? 500;
      respondProblem(
        res,
        status,
        ApiResponse.problemDetails(
          httpStatusTitle(status),
          err.message,
          status,
          err.code.toLowerCase(),
          instance,
        ),
      );
      return;
    }
    const code = (err as any)?.code;
    if (code === 'NOT_FOUND') {
      respondProblem(res, 404, ApiResponse.notFoundProblem('Identity', '', instance));
      return;
    }
    this.logger.error('sso.http.crash', { error: (err as any)?.message });
    respondProblem(res, 500, ApiResponse.internalServerProblem('Internal error', instance));
  }

  private errorRedirect(res: Response, code: string, sub: string | null): void {
    const url = appendQuery(this.config.errorPageUrl, 'code', code.toLowerCase());
    const final = sub ? appendQuery(url, 'sub', sub) : url;
    res.redirect(302, final);
  }
}

function parseProviderKind(raw: unknown): ProviderKind | null {
  if (raw === 'google' || raw === 'github') return raw;
  return null;
}

function pickReturnTo(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && raw.length > 0) return raw;
  return fallback;
}

function appendQuery(url: string, key: string, value: string): string {
  const u = new URL(url);
  u.searchParams.set(key, value);
  return u.toString();
}

function requestIp(req: Request): string | undefined {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string') return fwd.split(',')[0]?.trim();
  if (Array.isArray(fwd)) return fwd[0];
  return req.ip;
}

function respondProblem(res: Response, status: number, body: object): void {
  res.setHeader('Content-Type', 'application/problem+json');
  res.status(status).json(body);
}

function httpStatusTitle(status: number): string {
  if (status === 400) return 'Bad Request';
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  if (status === 404) return 'Not Found';
  if (status === 409) return 'Conflict';
  if (status === 502) return 'Bad Gateway';
  if (status === 503) return 'Service Unavailable';
  return 'Error';
}
