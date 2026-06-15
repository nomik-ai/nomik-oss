// 🔐 AUTH SERVICE - Universal Architecture Standard Implementation
// 100% COMPLIANT with 4-layer architecture
//
// Sentry preload — MUST be first, before any module that does HTTP/PG/Express
// work. instrument.ts calls platform.initSentry() with service='accounts-api'.
import './instrument';
import 'dotenv/config';
// Patches Express 4 so async-handler rejections propagate to the 4-arg error
// handler below instead of becoming process-killing unhandledRejections under
// Node 22's default `unhandledRejection=throw`. Same one-line backport applied
// across all Express-4 services post-2026-05-24 vault QA incident.
import 'express-async-errors';
import express, { Application, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import * as path from 'path';

import { createContainer, DIContainer, AppConfig, TYPES } from '@infrastructure/container/Container';
import { PostgresSessionRepository } from '@infrastructure/repositories/PostgresSessionRepository';
import { createAuthRoutes } from '@presentation/routes/authRoutes';
import { createMeRoutes } from '@presentation/routes/meRoutes';
import { createOrganizationRoutes } from '@presentation/routes/organizationRoutes';
import { createAdminS2sRoutes } from '@presentation/routes/adminS2sRoutes';
import { createInviteS2sRoutes } from '@presentation/routes/inviteS2sRoutes';
import { createPushDeviceRoutes } from '@presentation/routes/pushDeviceRoutes';
import { createNotifyS2sRoutes } from '@presentation/routes/notifyS2sRoutes';
import type { PushDeviceRepository } from '@domain/repositories/PushDeviceRepository';
import type { DeliverNotificationUseCase } from '@application/usecases/DeliverNotificationUseCase';
import { createSsoRoutes } from '@presentation/routes/ssoRoutes';
import { createJwksRoutes } from '@presentation/routes/jwksRoutes';
import { createOAuthRoutes } from '@presentation/routes/oauthRoutes';
import { OAuthController } from '@presentation/controllers/OAuthController';
import { OAuthAuthorizeUseCase } from '@application/usecases/OAuth/OAuthAuthorizeUseCase';
import { OAuthTokenUseCase } from '@application/usecases/OAuth/OAuthTokenUseCase';
import type { UserRepository } from '@domain/repositories/UserRepository';
import type { JwtTokenService as JwtTokenServiceType } from '@infrastructure/services/JwtTokenService';
import appConfig from '@config/environment';
import { EmailWebhookController } from '@presentation/controllers/EmailWebhookController';
import {
  ApiResponse,
  closeIdempotencyStore,
  Database,
  PostgresSuppressionList,
  RedisIdempotencyStore,
  RedisRateLimitStore,
  setSuppressionCheck,
  setIdempotencyStore,
  setDefaultRateLimitStore,
  createLogger,
  installGracefulShutdown,
  mountDbHealth,
  mountPoolMetrics,
  mountRedisHealth,
  mountTrustProxy,
  requestLogger,
  requestLogContext,
  setupExpressErrorHandler,
  closeAllRedisClients,
  assertServiceEnv,
  buildHealth,
  assertCloudOnly
} from '@nomik/platform';

// NEXT-4B — shared structured logger. See packages/platform/src/observability.
const bootLogger = createLogger({ service: 'accounts-api' });
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';

interface ErrorWithStatus extends Error {
  status?: number;
  statusCode?: number;
}

/** CORS options for the auth service. Exported so the preflight regression test exercises the
 *  EXACT same object the prod app mounts — guards against a future "tighten the list" edit
 *  silently dropping a header the browser sends (the 2026-05-28 baggage regression that blocked
 *  every login). Sentry browser SDK injects `sentry-trace` + `baggage` on outbound fetch;
 *  `X-Workspace-Id` rides workspace-scoped reads per the identity contract. */
// Typed via CorsOptions so `cors()` accepts it — `as const` here would make
// `methods` `readonly [...]` which CorsOptions rejects (it asks for `string[]`).
const corsAllowlist = (Array.isArray(appConfig.cors.origins)
  ? appConfig.cors.origins
  : String(appConfig.cors.origins).split(',')).map((o) => o.trim()).filter(Boolean);
// Dev also admits the Nomik Bridge extension (chrome-extension://<id>) — its dev id is dynamic so we
// can't pin it; in production add the PUBLISHED extension id to ALLOWED_ORIGINS explicitly instead.
const allowDevExtensionOrigins = process.env.NODE_ENV !== 'production';
export const CORS_OPTIONS: import('cors').CorsOptions = {
  origin: (origin, cb) => {
    const ok = !origin
      || corsAllowlist.includes(origin)
      || (allowDevExtensionOrigins && /^(chrome|moz)-extension:\/\//.test(origin));
    cb(null, ok);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'sentry-trace', 'baggage', 'X-Workspace-Id'],
  // 24h preflight cache. /v1/auth/me + /v1/me + /v1/auth/refresh fire on every
  // boot of every tab; default browser cache (5s Chrome / 0s Safari under
  // credentials:true) made every nav pay an OPTIONS RTT.
  maxAge: 86400,
};

export class AuthServiceApp {
  private app: Application;
  private container: DIContainer | null = null;

  constructor() {
    this.app = express();
  }

  async initialize(): Promise<void> {
    try {
      bootLogger.info('Starting Auth Service (Universal Architecture Standard)');

      // Map the validated, committed config (config/*.yaml + .env secrets, loaded
      // by @config/environment) into the container's AppConfig shape. The old
      // inline process.env reads are gone — config/*.yaml is the single source.
      const config: AppConfig = {
        database: {
          host: appConfig.database.host,
          port: appConfig.database.port,
          database: appConfig.database.database,
          username: appConfig.database.username,
          password: appConfig.database.password,
        },
        jwt: {
          accessTokenPrivateKey: appConfig.jwt.privateKey,
          accessTokenPublicKey: appConfig.jwt.publicKey,
          accessTokenExpiresIn: appConfig.jwt.accessExpiry,
          refreshTokenExpiresIn: appConfig.jwt.refreshExpiry,
          // Absolute session lifetime — the ceiling a continuously-refreshed
          // (active) session slides to before a forced re-login. Decoupled from
          // (and much wider than) the refresh TTL so an open tab kept alive by
          // the frontend's proactive refresh doesn't die at 24h.
          sessionAbsoluteExpiresIn: appConfig.jwt.sessionAbsoluteExpiry,
          issuer: appConfig.jwt.issuer,
          audience: appConfig.jwt.audience,
        },
        server: {
          port: appConfig.port,
          host: appConfig.host,
        },
        sso: appConfig.sso,
        workspacesApiUrl: appConfig.workspacesApiUrl,
        appUrl: appConfig.appUrl,
        emailReplyTo: appConfig.email.replyTo,
        push: appConfig.push,
      };

      // Create dependency injection container
      this.container = createContainer(config, bootLogger);
      await this.container.initialize();

      const logger = this.container.get<Logger>(TYPES.Logger);

      logger.info('Initializing Auth Service with 4-layer architecture');

      await this.setupDatabase();
      this.setupSecurity();
      this.setupWebhookRoutes();
      this.setupMiddleware();
      this.setupRoutes();
      this.setupErrorHandling();

      logger.info('Auth Service initialized successfully');
    } catch (error) {
      bootLogger.error('Failed to initialize Auth Service', {
        err: (error as Error)?.message,
        stack: (error as Error)?.stack,
      });
      throw error;
    }
  }

  private async setupDatabase(): Promise<void> {
    if (!this.container) throw new Error('Container not initialized');

    const logger = this.container.get<Logger>(TYPES.Logger);
    logger.info('📦 Database connection already established during container initialization');

    // Install the suppression check globally for sendEmail(). Both this
    // service and workspaces-api consult the same auth.email_suppressions
    // table (shared DB), so the check is identical across services.
    const db = this.container.get<Database>(TYPES.Database);
    setSuppressionCheck(new PostgresSuppressionList(db));
    logger.info('📭 Email suppression check installed (auth.email_suppressions)');

    // Install the Redis-backed idempotency store. sendTemplated() passes
    // template-scoped keys (e.g. `verify:<userId>:<tokenSuffix>`); duplicate
    // sends within TTL are no-ops. Fail-OPEN — a Redis outage degrades to
    // "send anyway" rather than blocking signup.
    setIdempotencyStore(new RedisIdempotencyStore());
    logger.info('🪪 Email idempotency store installed (Redis SETNX)');

    // Shared rate-limit store so the auth brute-force limits (login/register/
    // refresh/reset) hold FLEET-WIDE, not per-replica — without this the
    // effective limit is (max × replica count). Fail-OPEN: a Redis outage
    // degrades to per-instance limiting, never blocks auth. Resolved per-request
    // by the limiter, so this swap applies to limiters already constructed.
    setDefaultRateLimitStore(new RedisRateLimitStore());
    logger.info('🚦 Rate-limit store installed (shared Redis counter)');
  }

  // Mounted BEFORE setupMiddleware() so the webhook route's express.raw()
  // wins the body parser race vs. express.json() registered globally below.
  // Resend's Svix signature is computed over the EXACT raw request body —
  // any JSON parse-and-reserialize would silently invalidate the signature.
  private setupWebhookRoutes(): void {
    if (!this.container) throw new Error('Container not initialized');
    const logger = this.container.get<Logger>(TYPES.Logger);
    const db = this.container.get<Database>(TYPES.Database);

    const secret = process.env.RESEND_WEBHOOK_SECRET || '';
    if (!secret) {
      logger.warn('RESEND_WEBHOOK_SECRET not set — email webhook returns 503 until configured');
      this.app.post('/v1/internal/email/webhook', (_req, res) => {
        res.status(503).json({
          type: 'webhook-unconfigured',
          title: 'Webhook unconfigured',
          status: 503,
          detail: 'RESEND_WEBHOOK_SECRET not set on this service.'
        });
      });
      return;
    }

    const controller = new EmailWebhookController(
      new PostgresSuppressionList(db),
      secret,
      logger
    );
    this.app.post(
      '/v1/internal/email/webhook',
      express.raw({ type: '*/*', limit: '1mb' }),
      (req, res) => { void controller.handle(req, res); }
    );
    logger.info('🪝 Email webhook route mounted (POST /v1/internal/email/webhook)');
  }

  private setupSecurity(): void {
    if (!this.container) throw new Error('Container not initialized');

    const logger = this.container.get<Logger>(TYPES.Logger);

    logger.info('🔒 Configuring security middleware...');

    // Trust the Docker bridge + loopback as proxies (Traefik fronts every
    // request via the coolify bridge). Without this, req.ip is the bridge
    // IP and per-IP rate limiters (auth:login, auth:register, …) bucket
    // every client globally. See AUDIT-2026-05-29.md §6.2.
    mountTrustProxy(this.app);

    // gzip/deflate every JSON response. The /v1/auth/me + /v1/me payloads are
    // small, but every workspace tab calls them on boot — compression keeps
    // the cold-start chain (login → me → workspaces) as compact as possible.
    this.app.use(compression());

    // Security headers — CSP disabled. Service surfaces are JSON endpoints
    // (/v1/auth/*, /v1/me/*, webhooks) plus static /avatars (image bytes).
    // CSP only fires on HTML responses; emitting it on every JSON/image
    // response is ~400 bytes of wire overhead per call. HSTS retained because
    // it's a TLS-policy hint browsers honour cross-response.
    // CSP locked to defaultSrc 'none' — this service answers JSON + serves
    // static avatar bytes; never HTML. A misbehaving handler that accidentally
    // returns HTML (e.g. an error page from a misconfigured upstream) gets
    // the header anyway and the browser blocks every resource type. Cheap
    // defense-in-depth; the ~80-byte header overhead is negligible.
    // See AUDIT-2026-05-29.md §6.3.
    this.app.use(helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"] } },
      hsts: {
        maxAge: 31536000,
        includeSubDomains: true,
        preload: true
      }
    }));

    // CORS configuration. credentials:true + a specific origin allowlist (never
    // '*') is required for the browser to send the httpOnly session cookies
    // cross-origin. workspace-web (:3105) is the single user-facing UI calling
    // this service (console-web retired; backoffice-web talks to backoffice-api).
    this.app.use(cors(CORS_OPTIONS));

  }

  private setupMiddleware(): void {
    if (!this.container) throw new Error('Container not initialized');

    const logger = this.container.get<Logger>(TYPES.Logger);

    logger.info('⚙️ Configuring application middleware...');

    // N1 — auto-set `application/problem+json` for any RFC-7807-shaped
    // body. Historically each controller setHeader'd inline at most spots
    // but missed a few (password-reset/confirm 400 + 422 shipped as plain
    // `application/json` despite being problem-shaped). Wrapping res.json
    // closes the drift class without touching every call site.
    // Mounted BEFORE the body parser so the wrap is installed even when
    // express.json() throws — its error skips downstream regular middleware
    // but the error handler still calls our wrapped res.json.
    this.app.use((_req: Request, res: Response, next: NextFunction) => {
      const origJson = res.json.bind(res);
      res.json = ((body: any) => {
        if (
          body && typeof body === 'object' &&
          typeof body.type === 'string' &&
          typeof body.title === 'string' &&
          typeof body.status === 'number'
        ) {
          const existing = res.getHeader('Content-Type');
          if (!existing || !String(existing).includes('problem+json')) {
            res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
          }
        }
        return origJson(body);
      }) as any;
      next();
    });

    // Body parsing
    this.app.use(express.json({ limit: '10mb' }));
    // extended: false → Node's built-in querystring (5× faster); OAuth-callback
    // form bodies are flat key=value, no nested-object syntax needed.
    this.app.use(express.urlencoded({ extended: false, limit: '10mb' }));

    // Bind requestId + principalId + workspaceId to AsyncLocalStorage so every
    // logger.info(...) downstream carries the correlation breadcrumb. Honours
    // an inbound X-Request-Id (8-128 alnum/dash/underscore) — rejects spicy
    // values so log lines stay grep-safe.
    this.app.use(requestLogContext());

    // Access log — one structured http.request line per response with
    // {method, path, status, durationMs, requestId}. Skips /health + /ready
    // (the curl-every-30s noise floor that bloated this service to 819
    // lines in 5h per OBSERVABILITY §2.2). Replaces the inline
    // logger.info('HTTP Request', ...) middleware that logged
    // EVERY request including health checks.
    this.app.use(requestLogger({ logger }));
  }

  private setupRoutes(): void {
    if (!this.container) throw new Error('Container not initialized');

    const logger = this.container.get<Logger>(TYPES.Logger);

    logger.info('🛣️ Setting up routes...');

    // Health check — canonical {status,service,checks}; deep probes mounted below.
    const dbInstance = this.container.get<Database>(TYPES.Database);
    this.app.get('/health', (_req: Request, res: Response) => {
      const body = buildHealth('accounts-api', { database: dbInstance.getPoolStats().isConnected });
      res.status(body.status === 'healthy' ? 200 : 503).json(body);
    });

    // /health/db — PG pool stats for external monitoring (see P5.1 / P5.2).
    mountDbHealth(this.app, { service: 'accounts-api', db: dbInstance });
    // /health/redis — denylist + oauth-nonce + email-idempotency posture.
    mountRedisHealth(this.app, { service: 'accounts-api' });
    // /metrics/pool — Prometheus text exposition for PG + Redis + NATS gate.
    mountPoolMetrics(this.app, { service: 'accounts-api', db: dbInstance });

    // Static avatar files. AuthController.uploadAvatar writes 256×256 WebP
    // images to <cwd>/storage/avatars/<userId>.webp; this mount serves them
    // at /avatars/<userId>.webp. ETag + 7-day Cache-Control are fine because
    // every uploaded URL carries a ?v=<epoch> cache-buster the client added
    // on receive, so re-uploads invalidate without server help. Helmet's
    // CSP allows img-src https:+self+data: which covers this origin.
    const AVATAR_DIR = path.resolve(process.cwd(), 'storage', 'avatars');
    this.app.use('/avatars', express.static(AVATAR_DIR, {
      maxAge: '7d',
      etag: true,
      fallthrough: false,
    }));

    // API routes - using the TYPES symbols from the container
    const authController = this.container.get(TYPES.AuthController);
    const authMiddleware = this.container.get(TYPES.AuthMiddleware);
    const authRoutes = createAuthRoutes(authController as any, authMiddleware as any);

    // 2026 Standard: Mount routes at /v1/auth for proper API versioning
    this.app.use('/v1/auth', authRoutes);

    // D45 — /v1/me/* personal-scope routes (context_default).
    const meContextController = this.container.get(TYPES.MeContextController);
    const meRoutes = createMeRoutes(meContextController as any, authMiddleware as any);
    this.app.use('/v1/me', meRoutes);

    // NOTIFICATION-ENGINE — owner-scoped push subscription management
    // (/v1/me/push-config · /v1/me/push-devices). Same /v1/me prefix as meRoutes;
    // Express fans unmatched paths through to this router.
    const pushDeviceRepository = this.container.get<PushDeviceRepository>(TYPES.PushDeviceRepository);
    this.app.use('/v1/me', createPushDeviceRoutes(pushDeviceRepository, appConfig.push.vapidPublicKey, authMiddleware as any));

    // next-UX P5 — /v1/organizations/* org tier (membership-scoped; org_id is metadata only).
    const organizationController = this.container.get(TYPES.OrganizationController);
    const organizationRoutes = createOrganizationRoutes(organizationController as any, authMiddleware as any);
    this.app.use('/v1/organizations', organizationRoutes);

    // BACKOFFICE P3.2 — internal /v1/admin/_s2s/* routes pinned to caller
    // `backoffice-api`. Mounted before the catch-all 404. The handlers are
    // thin wrappers over UserRepository + JwtTokenService — every state
    // change goes through code that ALSO services the public auth surface,
    // so behavior (denylist fan-out, principal-cache invalidation, email
    // templates) stays consistent across operator and user paths.
    const userRepository = this.container.get<UserRepository>(TYPES.UserRepository);
    const jwtTokenService = this.container.get<JwtTokenServiceType>(TYPES.JwtTokenService);
    this.app.use('/v1/admin/_s2s', createAdminS2sRoutes(userRepository, jwtTokenService, logger));

    // BROWSER-EXTENSION-RELAY §5 — OAuth 2.0 Authorization Code + PKCE for the browser_extension
    // public client. /authorize is authenticated (aw_at cookie); /token is public (the PKCE verifier
    // is proof of possession). Constructed here from container deps (no Container.ts edit needed).
    const oauthController = new OAuthController(
      new OAuthAuthorizeUseCase(),
      new OAuthTokenUseCase(userRepository, jwtTokenService),
    );
    this.app.use('/v1/auth/oauth', createOAuthRoutes(oauthController, authMiddleware as any));

    // Invite-driven email verification — pinned to caller `workspaces-api`
    // (distinct prefix from the backoffice-pinned /v1/admin/_s2s above).
    this.app.use('/v1/internal/_s2s', createInviteS2sRoutes(userRepository, logger));

    // NOTIFICATION-ENGINE — s2s delivery driven by the workspaces-api
    // DeliveryDispatcher (push fan-out + email fallback). Pinned to workspaces-api.
    const deliverNotificationUseCase = this.container.get<DeliverNotificationUseCase>(TYPES.DeliverNotificationUseCase);
    this.app.use('/v1/internal/_s2s/notify', createNotifyS2sRoutes(deliverNotificationUseCase, logger));

    // WS-SSO-V1 — Google + GitHub OAuth at sign-in/sign-up. Only mounted when
    // the container has constructed an SsoController (≥1 provider enabled in
    // env). Same `authMiddleware` as /v1/auth so link/identities/unlink
    // honor the BFF cookie session unchanged.
    try {
      const ssoController = this.container.get(TYPES.SsoController);
      if (ssoController) {
        // Open-core boundary: SSO is a cloud-only (ee/) surface. Defense-in-depth
        // — under EDITION=oss it refuses even if a provider env was set.
        this.app.use('/v1/auth/sso', assertCloudOnly('Single sign-on'), createSsoRoutes(ssoController as any, authMiddleware as any));
      }
    } catch {
      // No SSO provider enabled — routes simply don't mount, /v1/auth/sso/*
      // falls through to the 404 handler below. Deploys that ship without
      // Google/GitHub OAuth credentials behave as if SSO didn't exist.
    }

    // PR6 JWKS — standard OIDC discovery surface at GET /.well-known/jwks.json.
    // Unauthenticated by design (keys are non-secret); other services + external
    // verifiers fetch + cache, pick the right public key by token's `kid` header.
    const jwtKeyRepo = this.container.get(TYPES.JwtKeyRepository);
    this.app.use('/.well-known', createJwksRoutes(jwtKeyRepo as any));

    // F-LOW-4 — catch-all 404 now emits RFC 7807 problem+json so the shape
    // matches every other error path on this service (was the lone holdout
    // returning the legacy {success,error} envelope).
    this.app.use('*', (req: Request, res: Response) => {
      res.status(404).json(ApiResponse.problemDetails(
        'route-not-found',
        'Route Not Found',
        404,
        `Route ${req.method} ${req.originalUrl} not found`,
        req.originalUrl,
        { requestId: uuidv4() }
      ));
    });
  }

  private setupErrorHandling(): void {
    if (!this.container) throw new Error('Container not initialized');

    const logger = this.container.get<Logger>(TYPES.Logger);

    logger.info('⚠️ Setting up error handling...');

    // Sentry must wrap Express error handling FIRST (S4 / D-OBS-23): every
    // exception thrown by a handler flows through Sentry's 4-arg middleware
    // BEFORE hitting the body-parse SyntaxError filter or the generic JSON
    // 5xx handler below. No-op when SENTRY_DSN is unset (D-SEN-2).
    setupExpressErrorHandler(this.app);

    // F-LOW-2 — body-parse failures used to fall through to the generic
    // handler and surface as 400 + INTERNAL_SERVER_ERROR + raw parser
    // message ("Unexpected token 'n', \"not json\" is not valid JSON").
    // Intercept the SyntaxError BEFORE the generic handler and emit a
    // clean problem+json — leaking parser internals was both ugly and
    // confusing. Explicit setHeader belt-and-suspenders against any
    // edge case where the wrap middleware doesn't apply.
    this.app.use((error: any, req: Request, res: Response, next: NextFunction) => {
      const isBodyParseError =
        error && (
          error.type === 'entity.parse.failed' ||
          (error instanceof SyntaxError && (error as any).status === 400 && 'body' in error)
        );
      if (!isBodyParseError) return next(error);
      res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
      res.status(400).json(ApiResponse.problemDetails(
        'malformed-request-body',
        'Malformed Request Body',
        400,
        'Request body is not valid JSON.',
        req.originalUrl,
        { requestId: uuidv4() }
      ));
    });

    // Global error handler — emits problem+json so all error paths match.
    this.app.use((error: ErrorWithStatus, req: Request, res: Response, _next: NextFunction) => {
      logger.error('Unhandled error', {
        error: error.message,
        stack: error.stack,
        url: req.url,
        method: req.method
      });

      const status = error.status || error.statusCode || 500;
      const detail = status === 500 ? 'An internal server error occurred.' : error.message;
      res.setHeader('Content-Type', 'application/problem+json; charset=utf-8');
      res.status(status).json(ApiResponse.problemDetails(
        status === 500 ? 'internal-server-error' : 'request-failed',
        status === 500 ? 'Internal Server Error' : 'Request Failed',
        status,
        detail,
        req.originalUrl,
        { requestId: uuidv4() }
      ));
    });
  }

  async start(): Promise<void> {
    if (!this.container) {
      await this.initialize();
    }

    const logger = this.container!.get<Logger>(TYPES.Logger);
    const port = appConfig.port;
    const nodeEnv = process.env.NODE_ENV || 'development';

    // D-PROV-2 (PROVISIONING-LIFECYCLE.md §2) — fail-fast env validation.
    // Fatal once APP_ENV=staging|production; warn-only during transition.
    assertServiceEnv({
      service: 'accounts-api',
      // DB connection failure is already loud (boot crashes), and the DB is
      // configured via discrete POSTGRES_* in deployed tiers — so we fail-fast
      // only on the silent degraders. Verified against prod env 2026-06-02.
      vars: [
        { name: 'JWT_PRIVATE_KEY', requiredInDeployed: true },
        { name: 'JWT_PUBLIC_KEY', requiredInDeployed: true },
        // GDPR personal-data erase (SECURITY-FIXES Ticket 1) POSTs to workspaces-api over s2s;
        // in a deployed tier this MUST be the real internal URL, never the localhost dev default
        // (else every "Erase my account" fails). prod/staging.yaml source it from ${WORKSPACES_API_URL}.
        { name: 'WORKSPACES_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
      ],
    });

    const server = this.app.listen(port, () => {
      logger.info(`🚀 Auth Service running on port ${port}`);
      logger.info(`🌍 Environment: ${nodeEnv}`);
      logger.info(`📚 API Documentation: http://localhost:${port}/auth`);
    });
    // HTTP keep-alive tuning — 65s outlives common ALB/CF idle (60s); the
    // default 5s closed connections faster than the auth-refresh cadence,
    // paying TCP+TLS reconnect on every silent-refresh. headersTimeout must
    // exceed keepAliveTimeout per Node's documented invariant.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    // Port-first graceful shutdown (shared contract). Without it, `tsx --watch`
    // sits in "Waiting for graceful termination..." forever, :3101 never frees,
    // and every `/v1/auth/me` proxy returns 502. closeAllConnections handles
    // browser keep-alives. onDrain closes the PG pool cleanly so in-flight
    // queries finish instead of being severed mid-statement on SIGTERM
    // (DIContainer.shutdown awaits db.close()). closeIdempotencyStore drains
    // the global Redis-backed email idempotency store registered above —
    // without it the Redis socket leaked across SIGTERM. closeAllRedisClients
    // is the SOTA backstop: it drains EVERY Redis socket that the @nomik/platform
    // factory registered (denylist, oauth-nonce, email-idempotency, …) so no
    // leak goes uncaught even when a new module starts using Redis later.
    // See docs/deployment/AUDIT-2026-05-29.md §6.1.
    installGracefulShutdown({
      server,
      timeoutMs: 3000,
      logger,
      onDrain: async () => {
        await Promise.allSettled([
          this.container!.shutdown(),
          closeIdempotencyStore(),
          closeAllRedisClients(),
        ]);
      },
    });

    // G-SM-18 — periodic expired/old-revoked session sweep. cleanupExpiredSessions
    // deletes rows past expiry (and revoked >30d). Runs once on boot then every
    // 6h; unref'd so it never holds the process open. Best-effort (logs + moves on).
    const sessionRepo = this.container!.get<PostgresSessionRepository>(TYPES.PostgresSessionRepository);
    const sweep = () => sessionRepo.cleanupExpiredSessions().catch((e: Error) =>
      logger.warn('Session cleanup sweep failed', { error: e.message }));
    void sweep();
    const cleanupTimer = setInterval(sweep, 6 * 60 * 60 * 1000);
    cleanupTimer.unref?.();
  }

  getApp(): Application {
    return this.app;
  }
}

// Start the service if this file is run directly
if (require.main === module) {
  const authService = new AuthServiceApp();
  authService.start().catch((error) => {
    bootLogger.error('Failed to start Auth Service', {
      err: error?.message,
      stack: error?.stack,
    });
    process.exit(1);
  });
}
