// 🤖 AGENT SERVICE - Universal Architecture Standard Implementation
//
// Sentry preload — MUST be first, before any module that does HTTP/PG/Express
// work. instrument.ts calls platform.initSentry() with service='agents-api'.
import './instrument';
// config/environment.ts imports 'dotenv/config' itself — the import here is
// kept as the canonical side-effect entry-point for the service.
import 'dotenv/config';
// Patches Express 4 so async-handler rejections propagate to the 4-arg error
// handler below instead of becoming process-killing unhandledRejections under
// Node 22's default `unhandledRejection=throw`. Same one-line backport applied
// across all Express-4 services post-2026-05-24 vault QA incident.
import 'express-async-errors';
import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { ApiResponse, buildHealth, Database, createLogger, installGracefulShutdown, mountDbHealth, mountPoolMetrics, mountRedisHealth, mountTrustProxy, requestLogger, requestLogContext, setupExpressErrorHandler, closeAllRedisClients, assertServiceEnv, type Logger } from '@nomik/platform';
import appConfig from '@config/environment';

// NEXT-4B — shared structured logger. See packages/platform/src/observability.
const bootLogger = createLogger({ service: 'agents-api' });
import { DIContainer, AppConfig, TYPES } from '@infrastructure/container/Container';
import { createAgentRoutes } from './presentation/routes/agentRoutes';
import { createAdminS2sRoutes } from './presentation/routes/adminS2sRoutes';
import { createAgentS2sRoutes } from './presentation/routes/agentS2sRoutes';
import type { AgentController } from '@presentation/controllers/AgentController';
import type { AgentRepository } from '@domain/repositories/AgentRepository';
import type { RuntimeApiClient } from '@infrastructure/http/RuntimeApiClient';

// Set service name for response builder
ApiResponse.setServiceName('agents-api');

export class AgentServiceApp {
  private app: Application;
  private container: DIContainer;

  constructor() {
    this.app = express();

    // Initialize dependency injection container with database config.
    // Non-secret config (host/port/db/user/searchPath/ssl) comes from the
    // committed config/*.yaml; only the password is a secret from .env.
    const diConfig: AppConfig = {
      database: {
        host: appConfig.database.host,
        port: appConfig.database.port,
        database: appConfig.database.database,
        username: appConfig.database.username,
        password: appConfig.database.password,
        searchPath: appConfig.database.searchPath,
        // SSL is opt-in — config.yaml sets ssl:true for staging/production;
        // the dev base defaults to false. No longer tied to NODE_ENV.
        ssl: appConfig.database.ssl,
        ...(appConfig.database.url ? { url: appConfig.database.url } : {}),
      },
      server: {
        port: appConfig.port,
        host: appConfig.host,
      },
    };

    this.container = new DIContainer(diConfig, bootLogger);
  }

  async initialize(): Promise<void> {
    bootLogger.info('Starting Agent Service (Universal Architecture Standard)');

    // Initialize dependency injection container and database
    await this.container.initialize();

    this.setupSecurity();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();

    bootLogger.info('Agent Service initialized successfully');
  }

  private setupSecurity(): void {
    // Trust the Docker bridge + loopback as proxies (Traefik fronts every
    // request via the coolify bridge). See AUDIT-2026-05-29.md §6.2.
    mountTrustProxy(this.app);
    // gzip/deflate every JSON response — fleet roster + status payloads
    // benefit most (the roster polls every 4s on the workspace UI).
    this.app.use(compression());
    // Security headers — CSP disabled (JSON-only API, never HTML); cuts the
    // ~400-byte CSP header off every response while keeping HSTS / X-Frame /
    // referrer-policy / etc. defaults.
    // JSON-only API: CSP locked to defaultSrc 'none' is defense-in-depth
    // for any accidental HTML response from a misbehaving handler. See
    // AUDIT-2026-05-29.md §6.3.
    this.app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"] } } }));

    // CORS configuration. credentials:true + explicit origins (never '*') so the
    // browser sends the httpOnly session cookie; both UIs call this service.
    this.app.use(cors({
      origin: appConfig.cors.origins,
      credentials: true,
      // 24h preflight cache — fleet roster polls every 4s; preflight RTTs add up.
      maxAge: 86400,
    }));

  }

  private setupMiddleware(): void {
    this.app.use(express.json());
    // Removed urlencoded parser — JSON-only service (no form-encoded routes);
    // dropping the middleware shaves ~50-200µs off every request.

    // Bind requestId + principalId + workspaceId to AsyncLocalStorage so every
    // logger.info(...) downstream carries the correlation breadcrumb. Honours
    // an inbound X-Request-Id (8-128 alnum/dash/underscore).
    this.app.use(requestLogContext());

    // Access log — one structured http.request line per response with
    // {method, path, status, durationMs, requestId}. Skips /health + /ready.
    const logger = this.container.get<Logger>(TYPES.Logger);
    this.app.use(requestLogger({ logger }));
  }

  private setupRoutes(): void {
    // Health check — canonical {status,service,checks}; deep probe at /health/db.
    this.app.get('/health', async (_req, res) => {
      let database = false;
      try {
        database = await this.container.get<Database>(TYPES.Database).healthCheck();
      } catch (error) {
        bootLogger.error('Health check failed', { err: (error as Error)?.message });
      }
      const body = buildHealth('agents-api', { database });
      res.status(body.status === 'healthy' ? 200 : 503).json(body);
    });

    // /health/db — pool stats for external monitoring. The combined /health
    // above already returns this nested under .database, but /health/db is
    // the dedicated single-purpose probe Prometheus-style scrapers expect.
    const dbInstance = this.container.get<Database>(TYPES.Database);
    mountDbHealth(this.app, { service: 'agents-api', db: dbInstance });
    // /health/redis — denylist posture (the only Redis client agents-api uses,
    // inherited from @nomik/platform's auth middleware).
    mountRedisHealth(this.app, { service: 'agents-api' });
    // /metrics/pool — Prometheus text exposition.
    mountPoolMetrics(this.app, { service: 'agents-api', db: dbInstance });

    // Import and mount actual agent routes with REAL implementations.
    //
    // ⚠ The s2s router is mounted BEFORE the user-auth router because Express matches
    // path prefixes in REGISTRATION ORDER, not most-specific-first. `/api/agents/_s2s/*`
    // is a sub-path of `/api/agents`, so without this ordering the user-auth chain on
    // /api/agents would 401 every service-token request before it reached the s2s router
    // (silent dead-letter — exactly the bug that hid the hire flow until this fix).
    try {
      const agentController = this.container.get<AgentController>(TYPES.AgentController);
      const dbConnection = this.container.get<Database>(TYPES.Database);
      const agentRoutes = createAgentRoutes(agentController, dbConnection);

      // s2s mount FIRST — the router below uses container.get() lazily inside each
      // handler so it sees the same singleton instances the user routes do.
      this.app.use('/api/agents/_s2s', createAgentS2sRoutes(this.container, bootLogger));
      bootLogger.info('Agent s2s routes mounted', {
        mount: '/api/agents/_s2s',
        callers: {
          lifecycle: 'runtime-api', start: 'workspaces-api', hire: 'runtime-api',
          'runtime-config': 'runtime-api',
          // Oracle fleet-management belt (proxied via runtime-api):
          profile: 'runtime-api', 'lifecycle-state': 'runtime-api', delete: 'runtime-api',
        },
      });

      // Dual mount: /api/agents (legacy paths in OnboardingPage/tests) +
      // /v1/agents (the platform-wide /v1 namespace the FE roster client uses
      // and the only one called out in INTEGRATION.md §FE↔BE). Same router
      // instance — identical behavior, identical auth — so future code only
      // has to know /v1 while existing /api callers keep working.
      this.app.use('/api/agents', agentRoutes);
      this.app.use('/v1/agents', agentRoutes);
      bootLogger.info('Agent routes mounted', { paths: ['/api/agents', '/v1/agents'] });

      // BACKOFFICE P3.2 — internal /v1/admin/_s2s/* routes pinned to caller
      // `backoffice-api`. Separate router from /api/agents/_s2s because
      // (a) the caller pin differs (router-level not per-route), and
      // (b) the URL prefix is the BACKOFFICE.md convention.
      const agentRepository = this.container.get<AgentRepository>(TYPES.AgentRepository);
      const runtimeApiClient = this.container.get<RuntimeApiClient>(TYPES.RuntimeApiClient);
      this.app.use('/v1/admin/_s2s', createAdminS2sRoutes(dbConnection, agentRepository, runtimeApiClient, bootLogger));
      bootLogger.info('Backoffice admin s2s routes mounted', { mount: '/v1/admin/_s2s', caller: 'backoffice-api' });
    } catch (error) {
      bootLogger.error('Failed to mount agent routes', {
        err: (error as Error)?.message,
        stack: (error as Error)?.stack,
      });
      throw error; // Don't continue with broken container - fail fast
    }

    // 404 handler (mounted LAST so any unmatched path falls here).
    this.app.use('*', (req, res) => {
      const response = ApiResponse.notFoundProblem(
        'Route',
        `${req.method} ${req.originalUrl}`,
        req.path,
        req.get('X-Request-ID')
      );
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(404).json(response);
    });
  }

  private setupErrorHandling(): void {
    // Sentry must wrap Express error handling FIRST (S4 / D-OBS-23): every
    // thrown exception flows through Sentry's 4-arg middleware BEFORE the
    // generic JSON 5xx handler below. No-op when SENTRY_DSN is unset.
    setupExpressErrorHandler(this.app);

    this.app.use((error: any, req: any, res: any, _next: any) => {
      bootLogger.error('unhandled error in request handler', {
        path: req.path,
        method: req.method,
        err: error?.message,
        stack: error?.stack,
      });

      const response = ApiResponse.internalServerProblem(
        'An unexpected error occurred',
        req.path
      );

      res.status(500).json(response);
    });
  }

  async start(): Promise<void> {
    await this.initialize();

    const port = appConfig.port;

    // D-PROV-2 (PROVISIONING-LIFECYCLE.md §2) — fail-fast env validation.
    // Peers (WORKSPACES_API_URL / RUNTIME_API_URL) are now non-secret config in
    // config/*.yaml — they no longer need assertServiceEnv checks. JWT_PUBLIC_KEY
    // remains a secret (required in .env for deployed tiers).
    assertServiceEnv({
      service: 'agents-api',
      vars: [
        { name: 'JWT_PUBLIC_KEY', requiredInDeployed: true },
      ],
    });

    const server = this.app.listen(port, () => {
      bootLogger.info('Agent Service listening', { port });
    });
    // HTTP keep-alive tuning — fleet roster polls hit this service every 4s;
    // the default 5s idle timeout closed connections right at the polling
    // cadence, paying TCP+TLS reconnect each time. 65s outlives common upstream
    // idles. headersTimeout MUST exceed keepAliveTimeout (Node invariant).
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    // Port-first graceful shutdown (shared contract). The previous handler
    // called server.close() with no timeout — it hung forever on open
    // EventSource/WS keep-alives and never freed :3102. The helper frees the
    // port first, then drains the container under a deadline.
    installGracefulShutdown({
      server,
      onDrain: async () => {
        // allSettled so a slow Redis quit doesn't block container teardown;
        // hard deadline upstream is the upper bound. closeAllRedisClients
        // drains the platform's denylist socket (the only Redis client this
        // service inherits) — without it the socket leaks across SIGTERM.
        await Promise.allSettled([
          this.container.shutdown(),
          closeAllRedisClients(),
        ]);
      },
      logger: bootLogger,
    });
  }

  async close(): Promise<void> {
    await this.container.shutdown();
  }

  getApp(): Application {
    return this.app;
  }
}

// Start the service if this file is run directly
if (require.main === module) {
  const agentService = new AgentServiceApp();
  agentService.start().catch((error) => {
    bootLogger.error('Failed to start Agent Service', {
      err: error?.message,
      stack: error?.stack,
    });
    process.exit(1);
  });
}