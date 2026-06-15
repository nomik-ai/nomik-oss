// 🟣 WORKSPACE SERVICE - Universal Architecture Standard Implementation
//
// Sentry preload — MUST be first, before any module that does HTTP/PG/Express
// work. instrument.ts calls platform.initSentry() with service='workspaces-api'.
import './instrument';
import 'dotenv/config';
// Patches Express 4's router so async handlers that reject propagate to the
// 4-arg error handler in setupErrorHandling instead of becoming process-killing
// unhandledRejections under Node 22's default `unhandledRejection=throw`.
// Without this, a single FK-violation in any async controller takes down the
// entire workspaces-api (observed live during connector-vault QA on 2026-05-24).
// Express 5 handles this natively; this import is the one-line backport for v4.
import 'express-async-errors';
import express, { Application } from 'express';
import { createServer, type Server as HttpServer } from 'http';
import { URL } from 'url';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { ApiResponse, buildHealth, createLogger, installGracefulShutdown, mountDbHealth, mountNatsHealth, mountPoolMetrics, mountRedisHealth, mountTrustProxy, requestLogger, requestLogContext, setupExpressErrorHandler, assertServiceEnv, RedisRateLimitStore, setDefaultRateLimitStore, Database, type Logger } from '@nomik/platform';
import type { Router } from 'express';
import { guardSingleInstance } from './infrastructure/process/singleInstanceGuard';
import { authorizeWsUpgrade } from './infrastructure/websocket/upgradeAuth';
import { WorkflowRunStreamWebSocketService } from './infrastructure/websocket/WorkflowRunStreamWebSocketService';
import { installProviderCloudIfEnabled } from './modules/connectors/provider-cloud';
import type { EventsBusPool } from './modules/connectors';

// SERVICE-ARCHITECTURE-CANONICAL §3 — the entire object-graph wiring +
// side-effect ordering lives in the DIContainer (NATS-ordering-sensitive,
// late-bound closures). server.ts resolves the built routers + infra deps it
// needs (db / pool / run-stream) and mounts them.
import { DIContainer, TYPES, createContainer } from '@infrastructure/container/Container';

// Set service name for response builder
ApiResponse.setServiceName('workspaces-api');

// NEXT-4B — shared structured logger. Available at module load so boot-time
// and post-crash error handlers (which run BEFORE WorkspaceServiceApp's
// constructor) get the same service tag + JSON shape as runtime logs.
const bootLogger = createLogger({ service: 'workspaces-api' });

export class WorkspaceServiceApp {
  private app: Application;
  private httpServer?: HttpServer;
  // SERVICE-ARCHITECTURE-CANONICAL §3 — the dependency-injection container owns
  // the whole object graph + its NATS-ordering-sensitive boot side-effects.
  // Built in initialize(); server.ts only resolves routers + infra deps from it.
  private container!: DIContainer;

  constructor() {
    this.app = express();
  }

  // Test seam: connectors-test.ts reads the live module to verify the Express
  // async-error path. Production callers should treat this as opaque. Resolved
  // from the container (which constructs + holds the live ConnectorsModule).
  public get connectorsModule(): import('./modules/connectors').ConnectorsModule | undefined {
    return this.container?.connectorsModule;
  }
  // WS-WORKFLOWS Phase 3 — workflow-run live event stream. Resolved from the
  // container so the upgrade dispatcher can route /v1/workspaces/:ws/workflow-runs/:runId/stream
  // upgrades after the shared authorizer verifies token + membership.
  private get workflowRunStream(): WorkflowRunStreamWebSocketService | undefined {
    return this.container?.getOptional<WorkflowRunStreamWebSocketService>(TYPES.WorkflowRunStream);
  }

  async initialize(): Promise<void> {
    bootLogger.info('Starting Workspace Service (Universal Architecture Standard)');

    // MOCK-PROVIDER-CLOUD — wire-level connector mock. Env-gated
    // (MOCK_PROVIDER_CLOUD); no-op + byte-identical production when unset.
    installProviderCloudIfEnabled(bootLogger);

    this.setupSecurity();
    this.setupMiddleware();
    // Shared rate-limit store so the per-route limiters (goals/knowledge/records/billing/…) hold
    // FLEET-WIDE, not per-replica — without this each replica counts independently and the effective
    // limit is (max × replica count), gutting the brute-force/abuse ceilings. Fail-OPEN: a Redis
    // outage degrades to per-instance limiting, never blocks the request. Resolved per-request by the
    // limiter, so this swap applies to limiters already constructed in the route modules. Mirrors
    // accounts-api/src/server.ts.
    setDefaultRateLimitStore(new RedisRateLimitStore());
    bootLogger.info('🚦 Rate-limit store installed (shared Redis counter)');
    // Build the whole object graph + run its boot side-effects (DB connect,
    // NATS pools/subscribers, seeders, schedulers) — order-sensitive, lives in
    // the container. Must complete before setupRoutes() resolves any router.
    this.container = createContainer(bootLogger);
    await this.container.initialize();
    this.setupRoutes();
    this.setupErrorHandling();

    bootLogger.info('Workspace Service initialized successfully');
  }

  private setupSecurity(): void {
    // Trust the Docker bridge + loopback as proxies (Traefik fronts every
    // request via the coolify bridge). See AUDIT-2026-05-29.md §6.2.
    mountTrustProxy(this.app);
    // gzip/deflate every JSON response. Mounted before helmet so it wraps
    // every downstream handler; auto-negotiates via Accept-Encoding.
    this.app.use(compression());
    // Security headers — CSP disabled (JSON-only API, never HTML); cuts the
    // ~400-byte CSP header off every response while keeping HSTS / X-Frame /
    // referrer-policy / etc. defaults.
    // JSON-only API: CSP locked to defaultSrc 'none' is defense-in-depth
    // for any accidental HTML response. See AUDIT-2026-05-29.md §6.3.
    this.app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"] } } }));

    // CORS configuration
    this.app.use(cors({
      // WS8 — workspace-web (3105) polls /v1/notifications inbox; included in
      // the dev default so the rewire's poll doesn't CORS-block silently.
      // Prod overrides via ALLOWED_ORIGINS env.
      origin: (origin, cb) => {
        const allow = process.env.ALLOWED_ORIGINS?.split(',').map((o) => o.trim()) || ['http://localhost:3105'];
        // Dev also admits the Nomik Bridge extension origin (dynamic id); prod pins it via ALLOWED_ORIGINS.
        const ok = !origin
          || allow.includes(origin)
          || (process.env.NODE_ENV !== 'production' && /^(chrome|moz)-extension:\/\//.test(origin));
        cb(null, ok);
      },
      credentials: true,
      // 24h preflight cache — saves an OPTIONS RTT on every X-Workspace-Id
      // / Authorization / Content-Type-JSON request (= every API call).
      maxAge: 86400,
    }));

  }

  private setupMiddleware(): void {
    // express.json captures rawBody for inbound-webhook paths so the
    // signature verifier (mounted later via express.raw) sees the EXACT
    // bytes the provider sent. Same trick as @nomik/billing's stripe
    // webhook but extended to the per-connector receiver under /v1/webhooks/*.
    // The LiveKit voice webhook (WS5) is a single project-level URL — extend
    // the rawBody guard to it so the SDK WebhookReceiver verifies the exact
    // bytes (do NOT add express.raw, which would fight this).
    const capturesRawBody = (url?: string): boolean =>
      !!url && (url.startsWith('/v1/webhooks/') || url === '/v1/voice/livekit/webhook'
        // Stripe webhook (mounted at app-root /webhooks/stripe, NOT /v1): the Stripe SDK verifies the
        // signature against the EXACT bytes, so capture rawBody here. The global express.json runs
        // BEFORE the route, so the route-level express.raw could never see the raw bytes — every
        // webhook 400'd (DEEP-AUDIT-2026-06-15 §re-verify, FULLSTACK P0-1).
        || url === '/webhooks/stripe'
        // Public workflow hook ingress — the per-trigger HMAC verifier needs the
        // EXACT bytes the external source sent (WS-WORKFLOWS P0, /v1/hooks/wf/:token).
        || url.startsWith('/v1/hooks/'));
    // 1mb (vs body-parser's 100kb default): inbound provider webhooks (Stripe,
    // GitHub, the public /v1/hooks/wf/:token workflow trigger) routinely exceed
    // 100kb, and at the default a legit signed hook was rejected with a generic
    // 500 BEFORE the controller's own size check could return a clean 413. Aligns
    // the parser cap with the workflow hook controller's MAX_BODY_BYTES.
    this.app.use(express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        if (capturesRawBody(req.url)) {
          (req as Express.Request).rawBody = Buffer.from(buf);
        }
      },
    }));
    // extended: false uses Node's built-in querystring (5× faster than the qs
    // library) — flat key=value parsing is all the OAuth callbacks + inbound
    // webhooks need. `req.body[a][b]` nested-object syntax isn't used here.
    this.app.use(express.urlencoded({
      extended: false,
      verify: (req, _res, buf) => {
        if (capturesRawBody(req.url)) {
          (req as Express.Request).rawBody = Buffer.from(buf);
        }
      },
    }));

    // Bind requestId + principalId + workspaceId to AsyncLocalStorage so every
    // logger.info(...) downstream carries the correlation breadcrumb. Honours
    // an inbound X-Request-Id (8-128 alnum/dash/underscore).
    this.app.use(requestLogContext());

    // Access log — one structured http.request line per response with
    // {method, path, status, durationMs, requestId}. Skips /health + /ready.
    this.app.use(requestLogger({ logger: bootLogger }));
  }

  private setupRoutes(): void {
    // The whole object graph + its boot side-effects already ran in
    // this.container.initialize() (called from initialize() before this). This
    // method is now THIN: mount the health probes + resolve the built routers.
    const container = this.container;

    // Health check — canonical {status,service,checks}; deep probes below.
    this.app.get('/health', (_req, res) => {
      const body = buildHealth('workspaces-api', {
        database: this.dbConnection?.getPoolStats().isConnected ?? false,
      });
      res.status(body.status === 'healthy' ? 200 : 503).json(body);
    });

    // /health/redis — denylist + cost-cap + oauth-nonce + email-idempotency posture.
    mountRedisHealth(this.app, { service: 'workspaces-api' });
    // /health/nats — EventsBusPool size + ReconnectGate stats. The pool ref is
    // resolved from the container per call; the snapshot fn is null-safe so the
    // route still answers cleanly when the pool wasn't built (NATS seed unset).
    mountNatsHealth(this.app, {
      service: 'workspaces-api',
      poolSnapshot: () => {
        const pool = this.eventsBusPool;
        if (!pool) return [];
        const entries = pool.entries();
        return [{
          name: 'events-bus',
          size: entries.length,
          extra: { workspaces: entries.length },
        }];
      },
    });

    // /health/db — pool stats for external monitoring (P5.1). The Database is
    // built + held by the container; resolve it for the deep probes (mounted
    // here, after container.initialize() guarantees it exists).
    const dbConnection = container.get<Database>(TYPES.Db);
    mountDbHealth(this.app, { service: 'workspaces-api', db: dbConnection });
    // /metrics/pool — Prometheus text exposition (PG + Redis + NATS gate).
    mountPoolMetrics(this.app, { service: 'workspaces-api', db: dbConnection });

    // 2026 Standard: Mount routes at /v1/* for proper API versioning.
    // SAME ORDER + SAME PATHS as the pre-refactor mounting block.
    this.app.use('/v1', container.get<Router>(TYPES.WorkspaceRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.TeamRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.InviteRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.KillswitchRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.AutonomyRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.AuditRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.AgentRuntimeRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.AnalyticsIngestRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.CostRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.TraceRoutes));
    // natsResolverRoutes — RETIRED (see comment at construction site above).
    this.app.use('/v1', container.get<Router>(TYPES.BillingRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.NotificationRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.KnowledgeRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.RecordsRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.ContextRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.AgendaRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.GoalsRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.BoardRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.InvoicingRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.ExternalAgentsRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.SuiteRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.CapabilitiesRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.ConnectorRoutes));
    // BROWSER-CONTROL T1.1 — s2s provisioning (runtime-api forwards a browser-captured
    // credential → vault). Pinned to caller 'runtime-api' inside the router.
    this.app.use('/v1', container.get<Router>(TYPES.ConnectorS2sRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.WebRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.WorkflowRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.WorkflowHookRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.OracleQuotaRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.TemplateRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.TemplateS2SRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.RecipeRoutes));

    // WS5 voice — number + call routes (when LiveKit is configured) + the
    // single project-level LiveKit webhook (unauthenticated; LiveKit-signed).
    // number/call/webhook are env-gated → resolved via getOptional (only set in
    // the container when the LiveKit env parsed). room + provider-s2s are always-on.
    const voiceNumberRoutes = container.getOptional<Router>(TYPES.VoiceNumberRoutes);
    const callRoutes = container.getOptional<Router>(TYPES.CallRoutes);
    if (voiceNumberRoutes) this.app.use('/v1', voiceNumberRoutes);
    if (callRoutes) this.app.use('/v1', callRoutes);
    this.app.use('/v1', container.get<Router>(TYPES.VoiceRoomRoutes));
    this.app.use('/v1', container.get<Router>(TYPES.VoiceProviderS2sRoutes));
    const livekitWebhookController = container.getOptional<{ webhook(req: any, res: any): unknown }>(TYPES.LiveKitWebhookController);
    if (livekitWebhookController) {
      this.app.post('/v1/voice/livekit/webhook', (req, res) => livekitWebhookController.webhook(req, res));
    }

    // Stripe webhook is mounted at the app root (NOT /v1) because Stripe's
    // dashboard configures one URL per environment; the route uses express.raw
    // inside the router so it bypasses the JSON body parser (signature requires
    // the exact bytes Stripe sent).
    this.app.use(container.get<Router>(TYPES.StripeWebhookRoutes));

    // BACKOFFICE P3.2 — internal /v1/admin/_s2s/* routes pinned to caller
    // `backoffice-api`. Each handler binds runInWorkspace({workspaceId}) so
    // workspace.workspaces RLS admits the mutation (the s2s connection has
    // no inbound workspace context otherwise).
    this.app.use('/v1/admin/_s2s', container.get<Router>(TYPES.AdminS2sRoutes));

    // GDPR right-to-erasure (SECURITY-FIXES Ticket 1) — pinned to caller
    // `accounts-api`. accounts-api resolves the caller's own principalId, POSTs
    // here to destroy their personal connector credentials + notification PII
    // across all workspaces in one superuser transaction, then clears
    // context_default. The connector + notification tables live here.
    // NDB-0 — runtime-api-pinned approval reads (the SOP sweeper's pending snapshot).
    // MOUNT ORDER MATTERS: this router auths PER-ROUTE, so non-matching paths fall through
    // untouched; the erase router below pins requireServiceAuth at ROUTER level, which would
    // 401 runtime-api's requests if it ran first.
    const { createInternalApprovalsS2sRoutes } = require('@presentation/routes/internalApprovalsS2sRoutes');
    this.app.use('/v1/internal/_s2s', createInternalApprovalsS2sRoutes(dbConnection, bootLogger));
    const { createInternalEraseS2sRoutes } = require('@presentation/routes/internalEraseS2sRoutes');
    this.app.use('/v1/internal/_s2s', createInternalEraseS2sRoutes(bootLogger));

    // 404 handler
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
    // Refuse (prod) / wait-then-refuse (dev) if a competing workspaces-api instance is already
    // live. Must run BEFORE any pool init — a racing process that boots PG/NATS/Redis and only
    // then discovers the duplicate has already done the damage (durable consumer split, double-
    // running pollers, etc.). See INCIDENT 2026-05-30 workspaces-api orphan watchers.
    guardSingleInstance();
    await this.initialize();

    const port = parseInt(process.env.PORT || '3103', 10);

    this.httpServer = createServer(this.app);

    // WS-WORKFLOWS Phase 3 — WebSocket upgrade dispatcher. Express
    // middleware does NOT run on upgrades, so every WS route is gated here:
    // first by authorizeWsUpgrade (token + workspace membership), then
    // delegated to the per-service handler. Currently only the workflow-run
    // stream lives here; mirror this branch for future WS surfaces.
    const dbForWs = this.getSharedDatabase();
    if (this.workflowRunStream && dbForWs) {
      this.workflowRunStream.initialize(this.httpServer);
      this.httpServer.on('upgrade', (request, socket, head) => {
        (async () => {
          try {
            const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
            // Only the workflow-run stream upgrades land here today. Anything
            // else is treated as 404-equivalent and the socket is destroyed.
            if (!WorkflowRunStreamWebSocketService.matchesPath(url.pathname)) {
              socket.destroy();
              return;
            }
            const ctx = await authorizeWsUpgrade(request, dbForWs);
            if (!ctx) {
              socket.destroy();
              return;
            }
            this.workflowRunStream!.handleUpgrade(request, socket, head, ctx);
          } catch (err) {
            bootLogger.error('WS upgrade dispatch failed', {
              err: (err as Error)?.message,
              path: request.url,
            });
            try { socket.destroy(); } catch { /* tolerate */ }
          }
        })().catch(() => { try { socket.destroy(); } catch { /* tolerate */ } });
      });
    }

    // HTTP keep-alive tuning — 65s outlives common ALB/CF idle (60s); default
    // 5s caused connection churn at the workspaces-poll cadence. headersTimeout
    // must exceed keepAliveTimeout per Node's documented invariant.
    this.httpServer.keepAliveTimeout = 65_000;
    this.httpServer.headersTimeout = 66_000;
    // D-PROV-2 (PROVISIONING-LIFECYCLE.md §2) — fail-fast env validation.
    // SUPERUSER_DATABASE_URL + PLATFORM_VAULT_KEY are the two that silently
    // degrade today (bg jobs no-op / vault dev-key fallback) — surfaced here.
    assertServiceEnv({
      service: 'workspaces-api',
      vars: [
        { name: 'SUPERUSER_DATABASE_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'PLATFORM_VAULT_KEY', requiredInDeployed: true },
        { name: 'JWT_PUBLIC_KEY', requiredInDeployed: true },
        { name: 'NATS_OPERATOR_SEED', requiredInDeployed: true },
        { name: 'NATS_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'AGENTS_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'RUNTIME_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'ACCOUNTS_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'APP_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
        { name: 'ALLOWED_ORIGINS', requiredInDeployed: true },
      ],
    });

    this.httpServer.listen(port, () => {
      bootLogger.info('Workspace Service listening', { port });
    });

    // Port-first graceful shutdown (shared contract). This service previously
    // had NO signal handler — Node's default SIGTERM exited uncleanly, tearing
    // down NATS/PG mid-flight. Now the port frees first, then the per-workspace
    // EventsBusPool (nc.drain) and the PG pool drain under the deadline. The
    // teardown order/contents live in the container's shutdown() (it owns the
    // pool + db + redis sockets it built).
    installGracefulShutdown({
      server: this.httpServer,
      onDrain: async () => {
        await this.container.shutdown();
      },
      logger: bootLogger,
    });
  }

  // WS upgrade dispatcher needs the Database instance. The container builds +
  // holds it; resolve it (getOptional so a pre-init call returns undefined
  // instead of throwing — matches the prior optional-field semantics).
  private getSharedDatabase(): Database | undefined {
    return this.container?.getOptional<Database>(TYPES.Db);
  }
  // Thin accessors resolving from the container — the graceful-shutdown handler
  // + health probes + WS upgrade dispatcher read these.
  private get dbConnection(): Database | undefined {
    return this.container?.getOptional<Database>(TYPES.Db);
  }
  private get eventsBusPool(): EventsBusPool | undefined {
    return this.container?.getOptional<EventsBusPool>(TYPES.EventsBusPool);
  }

  getApp(): Application {
    return this.app;
  }
}

// Start the service if this file is run directly
if (require.main === module) {
  const workspaceService = new WorkspaceServiceApp();
  workspaceService.start().catch((error) => {
    bootLogger.error('Failed to start Workspace Service', {
      err: error?.message,
      stack: error?.stack,
    });
    process.exit(1);
  });
}