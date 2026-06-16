// 🚀 SANDBOX SERVICE - Universal Architecture Standard TypeScript Implementation
// Sentry preload — MUST be first, before any module that does HTTP/PG/Express work.
import './instrument';
import 'dotenv/config';
// Patches Express 4 so async-handler rejections propagate to a 4-arg error
// handler instead of becoming process-killing unhandledRejections under Node
// 22's default `unhandledRejection=throw`. Same one-line backport applied
// across all Express-4 services post-2026-05-24 vault QA incident. The
// generic JSON 5xx handler is wired below after the route table.
import 'express-async-errors';
import express, { Application, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { createServer, Server } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import { DIContainer, TYPES } from './infrastructure/container/Container';
import { guardSingleInstance } from './infrastructure/process/singleInstanceGuard';
import { createSessionRoutes } from './presentation/routes/sessionRoutes';
import { createAgentRoutes } from './presentation/routes/agentRoutes';
import { createFileRoutes } from './presentation/routes/fsRoutes';
import { createS2sRoutes } from './presentation/routes/s2sRoutes';
import { createVoiceS2sRoutes } from './presentation/routes/voiceS2sRoutes';
import { createVoiceChannelS2sRoutes } from './presentation/routes/voiceChannelS2sRoutes';
import { createWakerAssertionS2sRoutes } from './presentation/routes/wakerAssertionS2sRoutes';
import { createHireProvisionS2sRoutes } from './presentation/routes/hireProvisionS2sRoutes';
import { createWorkspaceLifecycleS2sRoutes } from './presentation/routes/workspaceLifecycleS2sRoutes';
import type { HireFlowPort } from './application/hire/HireFlowCoordinator';
import { createHireRoutes } from './presentation/routes/hireRoutes';
import { AgentActivityWebSocketService } from './infrastructure/websocket/AgentActivityWebSocketService';
import { AgentChannelActivityWebSocketService } from './infrastructure/websocket/AgentChannelActivityWebSocketService';
import { AgentChannelWebSocketService } from './infrastructure/websocket/AgentChannelWebSocketService';
import { AgentEventsWebSocketService } from './infrastructure/websocket/AgentEventsWebSocketService';
import { WorkspaceWatchWebSocketService } from './infrastructure/websocket/WorkspaceWatchWebSocketService';
import { BrowserRelayWebSocketService, setBrowserRelayService } from './infrastructure/websocket/BrowserRelayWebSocketService';
import { createAuthMiddleware, buildHealth, resolveWorkspaceId, installGracefulShutdown, mountDbHealth, mountNatsHealth, mountPoolMetrics, mountRedisHealth, mountTrustProxy, createLogger, requestLogger, requestLogContext, setupExpressErrorHandler, closeAllRedisClients, assertServiceEnv, Database, MigrationRunner, type AuthedRequest } from '@nomik/platform';
import { authorizeWsUpgrade } from './infrastructure/websocket/upgradeAuth';
import { AgentMessagingAppService } from './application/services/AgentMessagingAppService';
import { operatorContext } from './infrastructure/messaging/operatorContext';
import { TerminalWebSocketService } from './infrastructure/websocket/TerminalWebSocketService';
import { DockerContainerService } from './infrastructure/docker/DockerContainerService';
import { NatsConnectionProvider } from './infrastructure/messaging/NatsConnectionProvider';
import { CreateSessionUseCase } from './application/usecases/CreateSession/CreateSessionUseCase';
import { SandboxSessionController } from './presentation/controllers/SandboxSessionController';
import { CostCapHardSubscriber } from './infrastructure/messaging/CostCapHardSubscriber';
import { AgentMessagingController } from './presentation/controllers/AgentMessagingController';
import { RuntimeBuildController } from './presentation/controllers/RuntimeBuildController';
import { FileSystemController } from './presentation/controllers/FileSystemController';
import { HireController } from './presentation/controllers/HireController';
import type { HireRepository } from './domain/hire/HireRepository';
import { createAdminObservabilityRoutes } from '@presentation/routes/adminObservabilityRoutes';
import { createAdminS2sRoutes } from '@presentation/routes/adminS2sRoutes';
import { OrphanSessionSweeper } from '@application/services/OrphanSessionSweeper';
// Platform structured logger. Replaces the inline winston.configure +
// colorize+simple block (D-OBS-1 site #4). Containers and CI get JSON;
// the platform helper branches to a TTY-pretty format only when
// NODE_ENV=development && process.stdout.isTTY (D-OBS-18).
const bootLogger = createLogger({ service: 'runtime-api' });
interface BodyParserError extends Error {
  type?: string;
  status?: number;
  expected?: number;
  length?: number;
  limit?: number;
}

function bodyParserProblemHandler(err: BodyParserError, req: Request, res: Response, next: NextFunction): void {
  // Only body-parser/raw-body errors carry .type — everything else falls through to Express's default.
  if (!err || typeof err !== 'object' || !err.type || res.headersSent) return next(err);
  const map: Record<string, { status: number; slug: string; title: string }> = {
    'entity.too.large':   { status: 413, slug: 'payload-too-large',     title: 'Payload Too Large' },
    'entity.parse.failed':{ status: 400, slug: 'invalid-json',           title: 'Invalid JSON' },
    'entity.verify.failed':{status: 400, slug: 'invalid-body',           title: 'Invalid Body' },
    'request.aborted':    { status: 400, slug: 'request-aborted',        title: 'Request Aborted' },
    'request.size.invalid':{status: 400, slug: 'invalid-content-length', title: 'Invalid Content-Length' },
    'stream.encoding.set':{ status: 500, slug: 'stream-encoding-set',    title: 'Stream Encoding Set' },
    'parameters.too.many':{ status: 413, slug: 'too-many-parameters',    title: 'Too Many Parameters' },
    'charset.unsupported':{ status: 415, slug: 'unsupported-charset',    title: 'Unsupported Charset' },
    'encoding.unsupported':{status: 415, slug: 'unsupported-encoding',   title: 'Unsupported Encoding' },
  };
  const m = map[err.type];
  if (!m) return next(err);
  // Don't leak the request body details — limit/length are OK (they're caller-provided or
  // configured), but the underlying message can include partial body. Use a fixed detail.
  res.status(m.status).type('application/problem+json').json({
    type: `https://api.nomik.ai/problems/${m.slug}`,
    title: m.title,
    status: m.status,
    detail: err.type === 'entity.too.large' && err.limit
      ? `Request body exceeds the ${err.limit}-byte limit.`
      : m.title,
    instance: req.path,
  });
}

export class SandboxService {
  private app: Application;
  private server: Server;
  private container: DIContainer;
  private port: number;
  constructor() {
    this.app = express();
    this.server = createServer(this.app);
    this.container = new DIContainer();
    this.port = parseInt(process.env.PORT || '3104');
    this.setupMiddleware();
    this.setupBasicRoutes();
    this.setupHealthCheck();
    this.setupGracefulShutdown();
  }
  private setupMiddleware(): void {
    // Trust the Docker bridge + loopback as proxies (Traefik fronts every
    // request via the coolify bridge). See AUDIT-2026-05-29.md §6.2.
    mountTrustProxy(this.app);
    // gzip/deflate every JSON response (channel-messages is the load-bearing
    // one — a 200-message transcript is 50-300 KB raw / 10-60 KB gzipped).
    // Mounted FIRST so it wraps every downstream handler; `filter` skips
    // requests with `Cache-Control: no-transform` (per RFC 9111). Negotiates
    // the encoding via `Accept-Encoding` so browsers without gzip still work.
    // Note: WebSocket upgrades bypass the Express middleware chain — they go
    // through `noServer` handlers directly off the http.Server, so compression
    // here doesn't touch the chat-stream / activity sockets (those need
    // `perMessageDeflate` on the WebSocketServer constructor — separate fix).
    this.app.use(compression());
    // Security middleware — CSP is disabled because this service serves
    // JSON + WS, never HTML. CSP only fires on HTML pages; emitting the
    // ~400-byte CSP header on every JSON response is pure overhead. The
    // remaining helmet defaults (HSTS, X-Frame-Options, X-Content-Type-Options,
    // referrer policy, etc.) still apply and are valuable on the API surface.
    // JSON + WS surface; CSP locked to defaultSrc 'none' is defense-in-depth
    // for any accidental HTML response. See AUDIT-2026-05-29.md §6.3.
    this.app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"] } } }));
    // CORS
    this.app.use(cors({
      origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3104', 'http://localhost:3105'],
      credentials: true,
      // Cache the preflight OPTIONS response for 24h (default browser cache is
      // 5s in Chrome, 0s in Safari/Firefox under credentials:true). With
      // workspace-web hitting runtime-api on every channel poll + every WS
      // upgrade, this cuts ~one OPTIONS RTT per polled request that would
      // otherwise re-run the full middleware chain for nothing.
      maxAge: 86400,
    }));
    // Body parsing — JSON only. The urlencoded parser was a copy-paste from
    // the auth service template; this service has zero form-encoded routes
    // (every controller reads `req.body` as JSON), so dropping the middleware
    // removes ~50-200µs from every request.
    this.app.use(express.json({ limit: '1mb' }));

    // Structured access logging — the other 3 services already mount these via
    // @nomik/platform; runtime-api was the only one missing them, which made
    // hot-path perf investigation a black box (no per-request {method, path,
    // status, durationMs, requestId} line; no ALS context for downstream
    // logger.info calls inside the NATS gateway / channel store). Mounted AFTER
    // body-parsing so request size is accurate; BEFORE auth so unauth'd hits
    // still record. Skips /health + /ready by default.
    this.app.use(requestLogContext());
    this.app.use(requestLogger({ logger: bootLogger }));

    bootLogger.info('🛡️ Security middleware initialized');
  }
  private setupBasicRoutes(): void {
    // Favicon route to prevent 404
    this.app.get('/favicon.ico', (req, res) => {
      res.status(204).end();
    });
    bootLogger.info('🛣️ Basic routes configured');
  }
  private setupApiRoutes(): void {
    // WS11 §2.3 — internal s2s routes mounted BEFORE the user-auth middleware
    // so the service-token verifier runs first and the user-auth chain (req.user
    // + recordHuman + operatorContext) is bypassed entirely for service callers.
    // agents-api → runtime-api session-create flows through here (with a
    // service token + body.requestedBy); humans never hit this mount.
    // WS5 voice brain-relay (§4.1). Mounted at the MORE SPECIFIC /_s2s/voice and
    // BEFORE the agents-api _s2s router below — Express matches in registration
    // order, so a `voice-worker`-token request routes here; the broader router's
    // requireServiceAuth('agents-api') would otherwise reject it.
    this.app.use(
      '/api/sandbox/_s2s/voice',
      createVoiceS2sRoutes(
        this.container.get<AgentMessagingAppService>(TYPES.AgentMessagingAppService),
        this.container.get<Database>(TYPES.DatabaseConnection),
      ),
    );

    // WS5 — workspaces-api → runtime-api: materialize a phone call's grp. channel (D-VOICE-34).
    // Pinned to the workspaces-api service caller; mounted at the MORE SPECIFIC path BEFORE the
    // broad `_s2s` (agents-api) router so Express routes it here.
    this.app.use(
      '/api/sandbox/_s2s/voice-channel',
      createVoiceChannelS2sRoutes(
        this.container.get<AgentMessagingAppService>(TYPES.AgentMessagingAppService),
      ),
    );

    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7 — workspaces-api → runtime-api: mint the
    // X-Waker-Assertion for the approval-resolution wake (ApprovalNotifier can't sign it). Pinned to
    // the workspaces-api caller; mounted at the MORE SPECIFIC path before the broad `_s2s` router.
    this.app.use(
      '/api/sandbox/_s2s/waker-assertion',
      createWakerAssertionS2sRoutes(this.container.get<Database>(TYPES.DatabaseConnection)),
    );

    // Instant-kickoff hire path — workspaces-api (which owns the PG approval) calls this on Approve
    // to provision the agent SYNCHRONOUSLY (no NATS hop), then mirrors the terminal state onto PG.
    // Pinned to the workspaces-api caller; mounted at the MORE SPECIFIC path before the broad router.
    this.app.use(
      '/api/sandbox/_s2s/hire',
      createHireProvisionS2sRoutes(
        this.container.get<HireFlowPort>(TYPES.HireFlowCoordinator),
        this.container.get<HireRepository>(TYPES.HireRepository),
        this.container.get<Database>(TYPES.DatabaseConnection),
      ),
    );

    // Workspace lifecycle s2s ops from workspaces-api: GDPR erase teardown (P1-20, terminate the
    // workspace's running agent containers before its data planes drop) + cost-cap hard-enforcement
    // hot-add (P1-31, subscribe a freshly-created workspace's cap.hard subject so the hard cost cap
    // fires without a runtime-api restart). Pinned to the workspaces-api caller; mounted at the MORE
    // SPECIFIC path before the broad agents-api router (which would reject its token).
    this.app.use(
      '/api/sandbox/_s2s/workspaces',
      createWorkspaceLifecycleS2sRoutes(
        this.container.get<SandboxSessionController>(TYPES.SessionController),
        this.container.get<CostCapHardSubscriber>(TYPES.CostCapHardSubscriber),
        this.container.get<Database>(TYPES.DatabaseConnection),
      ),
    );

    this.app.use(
      '/api/sandbox/_s2s',
      createS2sRoutes(
        this.container.get<CreateSessionUseCase>(TYPES.CreateSessionUseCase),
        this.container.get<SandboxSessionController>(TYPES.SessionController),
        this.container.get<AgentMessagingAppService>(TYPES.AgentMessagingAppService),
        this.container.get<Database>(TYPES.DatabaseConnection),
      ),
    );

    // BACKOFFICE P3.2 — internal /v1/admin/_s2s/* routes pinned to caller
    // `backoffice-api`. 2 routes (sandbox.kill + hire.force_finalize). Mounted
    // BEFORE the user-auth chain on /api/sandbox so the service-token path
    // doesn't get re-checked against a user JWT.
    //
    // P5.4: observability sub-router mounted FIRST so the more-specific
    // /observability/* prefix matches before the action router's catch-all
    // 404. Both share the requireServiceAuth('backoffice-api') pin.
    {
      this.app.use('/v1/admin/_s2s', createAdminObservabilityRoutes(bootLogger));

      this.app.use(
        '/v1/admin/_s2s',
        createAdminS2sRoutes(
          this.container.get<Database>(TYPES.DatabaseConnection),
          this.container.get<SandboxSessionController>(TYPES.SessionController),
          this.container.get<HireRepository>(TYPES.HireRepository),
          bootLogger,
        ),
      );
    }

    // WS-ISO: control-plane JWT guard is required for every runtime API call — the
    // migration-window mode is gone (callers must send a valid token).
    this.app.use('/api/sandbox', createAuthMiddleware({ required: true, requireActive: true }));

    // WS-ISO — per-request operator (no singleton). The ALS makes the caller's principal visible
    // to every Gateway / use-case method dispatched under this request. We also register the
    // principal as a known human so the Gateway's background NATS consumers / KV watchers can
    // classify senders/recipients without a request context (request-path = ALS, background = cache).
    const messaging = this.container.get<AgentMessagingAppService>(TYPES.AgentMessagingAppService);
    this.app.use('/api/sandbox', (req, _res, next) => {
      const principal = (req as AuthedRequest).user;
      if (!principal) return next();
      messaging.recordHuman(principal.id, principal.displayName);
      // workspaceId is the tenant boundary for every NATS publish on this request's
      // path — sourced from X-Workspace-Id (the same header requireRole / workspaceContext
      // gate on downstream, so a bogus value is rejected before it can be used).
      const workspaceId = resolveWorkspaceId(req);
      operatorContext.run(
        { principalId: principal.id, principalName: principal.displayName, workspaceId },
        () => next(),
      );
    });

    const sessionController = this.container.get<SandboxSessionController>(TYPES.SessionController);
    const dbConnection = this.container.get<Database>(TYPES.DatabaseConnection);
    this.app.use('/api/sandbox', createSessionRoutes(sessionController, dbConnection));

    // BROWSER-CONTROL PR4b — the browser-unit broker's gate callback. Authenticated by the
    // per-session gate token (Bearer), NOT an agent JWT → registered OUTSIDE the /api/sandbox
    // auth middleware. Reachable from the unit over the tenant net (runtime-api hub alias).
    this.app.post('/internal/browser-gate', (req, res) => sessionController.browserGate(req, res));

    // BROWSER-CONTROL T1.1 — the broker's out-of-band capture channel. The unit POSTs a
    // captured credential here (per-session gate-token Bearer) → forwarded to workspaces-api's
    // vault over s2s. The secret never passes through the agent/model. Same auth + mount posture
    // as /internal/browser-gate (outside /api/sandbox; reachable from the unit over the tenant net).
    this.app.post('/internal/browser-capture', (req, res) => sessionController.browserCapture(req, res));

    const agentMessagingController = this.container.get<AgentMessagingController>(TYPES.AgentMessagingController);
    const runtimeBuildController = this.container.get<RuntimeBuildController>(TYPES.RuntimeBuildController);
    this.app.use('/api/sandbox', createAgentRoutes(agentMessagingController, dbConnection, runtimeBuildController));

    // PR1 — hire lifecycle (HireRequest aggregate). Mounted after the auth
    // middleware so callers must present an agent or operator JWT. The
    // controller binds its own per-request workspaceContext via
    // db.runInWorkspace using the X-Workspace-Id header (validated to UUID
    // shape; cross-tenant writes still fail closed under FORCEd RLS).
    this.app.use('/api/sandbox', createHireRoutes(this.container.get<HireController>(TYPES.HireController), dbConnection));

    this.app.use('/api/sandbox', createFileRoutes(this.container.get<FileSystemController>(TYPES.FileSystemController), dbConnection));
    // Sentry must wrap Express error handling FIRST (S4 / D-OBS-23): every
    // thrown exception flows through Sentry's 4-arg middleware BEFORE the
    // body-parse problem-mapper and the generic JSON 5xx handler below. No-op
    // when SENTRY_DSN is unset (D-SEN-2). Closes the runtime-api gap flagged
    // in §2.8 of the spec (runtime-api had Sentry.init but no Express handler).
    setupExpressErrorHandler(this.app);
    // R2-LOW-2 — body-parser errors (PayloadTooLarge from express.json/raw limits, malformed
    // JSON, aborted reads) otherwise render Express's HTML stack trace, leaking node_modules
    // paths and breaking clients that expect application/problem+json. This 4-arg handler
    // must come AFTER all routes; Express only routes errors to handlers with 4 params.
    this.app.use(bodyParserProblemHandler);
    // Generic JSON 5xx handler — catches any rejected async-handler promise
    // routed by express-async-errors. Must come AFTER bodyParserProblemHandler
    // so parser errors hit their own typed mapper first. Mirrors the shape used
    // by workspaces-api / accounts-api / agents-api.
    this.app.use((error: Error, req: Request, res: Response, _next: NextFunction): void => {
      bootLogger.error('Unhandled error:', { message: error?.message, stack: error?.stack, path: req.path });
      if (res.headersSent) return;
      res.status(500).type('application/problem+json').json({
        type: 'https://api.nomik.ai/problems/internal-server-error',
        title: 'Internal Server Error',
        status: 500,
        detail: 'An unexpected error occurred',
        instance: req.path,
      });
    });
    bootLogger.info('🛣️ API routes configured');
  }
  private setupHealthCheck(): void {
    this.app.get('/health', async (_req, res) => {
      let database = false;
      try {
        database = await this.container.get<Database>(TYPES.DatabaseConnection).testConnection();
      } catch (error) {
        bootLogger.warn('Database health check failed:', error);
      }
      let docker = false;
      try {
        docker = await this.container.get<DockerContainerService>(TYPES.DockerService).ping();
      } catch (error) {
        bootLogger.warn('Docker health check failed:', error);
      }
      const body = buildHealth('runtime-api', { database, docker });
      res.status(body.status === 'healthy' ? 200 : 503).json(body);
    });

    // /health/db — single-purpose pool stats for Prometheus-style scrapers.
    // /health (above) returns a richer payload but mixes Docker + DB; this
    // is the focused probe external monitoring should hit.
    //
    // Lazy db-getter: the DI container builds the Database lazily and may
    // not have it ready at mount time. Resolving per-request prevents the
    // "undefined db at handler invocation" trap caught by live curl on
    // 2026-05-30. Same applies to mountPoolMetrics below.
    const dbGetter = () => this.container.get<Database>(TYPES.DatabaseConnection);
    mountDbHealth(this.app, { service: 'runtime-api', db: dbGetter });
    // /health/redis — denylist posture (the only Redis client runtime-api uses,
    // via @nomik/platform's auth middleware).
    mountRedisHealth(this.app, { service: 'runtime-api' });
    // /metrics/pool — Prometheus text exposition (PG + Redis + NATS gate).
    mountPoolMetrics(this.app, { service: 'runtime-api', db: dbGetter });
    // /health/nats — NatsConnectionProvider size + ReconnectGate stats.
    mountNatsHealth(this.app, {
      service: 'runtime-api',
      poolSnapshot: () => {
        const pool = this.container.get<NatsConnectionProvider>(TYPES.NatsConnectionProvider);
        const size = pool.size();
        return [{ name: 'workspace-nats', size, extra: { workspaces: size } }];
      },
    });
  }
  private setupGracefulShutdown(): void {
    // Port-first graceful shutdown (shared contract). The previous handler closed
    // the HTTP listener LAST, after a 10s NATS/PTY/DB drain — so :3104 stayed
    // bound for the whole drain, and under `--watch` the restart child hit
    // EADDRINUSE and parked. The helper frees the port first, then drains the
    // WebSocket services, NATS pool, PTY sessions, and DB under the deadline.
    installGracefulShutdown({
      server: this.server,
      timeoutMs: 10000,
      logger: bootLogger,
      onDrain: async () => {
        // D-SOP-3/4 — the container owns its teardown order: 6 WS services .close(),
        // then gateway.stop() (awaits in-flight ack/nak/DLQ BEFORE drainAll closes
        // NATS), then the NATS pool, PTY sessions, and DB pool. Phase 3 (2026-05-30):
        // gateway.stop() awaits consumer iterators so in-flight handlers complete.
        await this.container.shutdown();
        // SOTA backstop — drain any Redis socket the @nomik/platform factory
        // registered (denylist is the active one in runtime-api; future Redis
        // uses pick up the same drain automatically). NOT container-owned.
        await closeAllRedisClients();
      },
    });
    // Add global error handlers for resilience
    process.on('uncaughtException', (error) => {
      bootLogger.error('❌ Uncaught Exception:', error);
      // Don't exit - log and continue in development
      if (process.env.NODE_ENV === 'production') {
        process.exit(1);
      }
    });
    process.on('unhandledRejection', (reason, promise) => {
      bootLogger.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
      // Don't exit - log and continue in development
      if (process.env.NODE_ENV === 'production') {
        process.exit(1);
      }
    });
  }
  async start(): Promise<void> {
    // Refuse (prod) / wait-then-refuse (dev) if a competing runtime-api instance is already live.
    // Must run BEFORE any pool init — a racing process that boots PG/NATS/Redis pools and only
    // then discovers the duplicate has already done the damage (NATS consumer split, port thrash,
    // etc.). See INCIDENT 2026-05-30 runtime-api orphan watchers.
    guardSingleInstance();
    try {
      // Initialize container services
      await this.container.initialize();
      // Setup API routes after container is initialized
      this.setupApiRoutes();
      // DB readiness gate — three states, no silent half-boot:
      //   1. PG reachable + migrations succeed → fully online (prod + dev).
      //   2. PG unreachable                    → dev only, in-memory mode (warn loud, no migrations).
      //   3. PG reachable but a migration THROWS → hard fail (dev + prod). Migration failures
      //      used to be swallowed in dev mode, leaving the pool half-alive — every subsequent
      //      query then threw `Client was closed and is not queryable` (see channel-relay
      //      incident 2026-05-26: Oracle's reply silently dropped because PostgresSandboxSession
      //      Repository.findAll threw on a stale-owner DDL failure in migration 010). Per the
      //      `staging-IS-production` doctrine, the same standard applies in both envs.
      const databaseService = this.container.get<Database>(TYPES.DatabaseConnection);
      const isConnected = await databaseService.testConnection();
      if (isConnected) {
        const migrationRunner = this.container.get<MigrationRunner>(TYPES.MigrationRunner);
        await migrationRunner.runMigrations();
        bootLogger.info('✅ Database connected and migrations completed');
      } else if (process.env.NODE_ENV === 'production') {
        bootLogger.error('❌ Database connection failed - cannot start service');
        process.exit(1);
      } else {
        bootLogger.warn('⚠️ Postgres unreachable - running in-memory (dev only, no persistence)');
      }
      // Initialize WebSocket service with error handling
      const websocketService = this.container.get<TerminalWebSocketService>(TYPES.WebsocketService);
      try {
        websocketService.initialize(this.server);
        bootLogger.info('WebSocket service initialized successfully');
      } catch (wsError) {
        bootLogger.error('WebSocket initialization failed', {
          err: (wsError as Error)?.message,
          stack: (wsError as Error)?.stack,
        });
        throw wsError;
      }
      // Initialize agent activity + channel WebSocket services
      const agentActivityWebSocketService = this.container.get<AgentActivityWebSocketService>(TYPES.AgentActivityWebSocketService);
      agentActivityWebSocketService.initialize(this.server);
      const agentChannelActivityWebSocketService = this.container.get<AgentChannelActivityWebSocketService>(TYPES.AgentChannelActivityWebSocketService);
      agentChannelActivityWebSocketService.initialize(this.server);
      const agentChannelWebSocketService = this.container.get<AgentChannelWebSocketService>(TYPES.AgentChannelWebSocketService);
      agentChannelWebSocketService.initialize(this.server);
      const agentEventsWebSocketService = this.container.get<AgentEventsWebSocketService>(TYPES.AgentEventsWebSocketService);
      agentEventsWebSocketService.initialize(this.server);
      const workspaceWatchWebSocketService = this.container.get<WorkspaceWatchWebSocketService>(TYPES.WorkspaceWatchWebSocketService);
      workspaceWatchWebSocketService.initialize(this.server);
      // Browser Extension Relay rendezvous (BROWSER-EXTENSION-RELAY §3). Self-contained; not DI-bound
      // (the device-backend HTTP trigger that calls requestPairing() is a separate, later piece, and
      // Container.ts wiring is deferred). Mounted here so the extension↔unit tunnel works end-to-end.
      const browserRelayWebSocketService = new BrowserRelayWebSocketService(this.container.get<Database>(TYPES.DatabaseConnection));
      browserRelayWebSocketService.initialize(this.server);
      setBrowserRelayService(browserRelayWebSocketService); // reachable from the device-backend trigger
      // Setup WebSocket upgrade handler for RESTful routing.
      //
      // Control-plane auth for WS. WS can't send headers, so the token rides as
      // `?token=` and the workspace id as `?workspaceId=` (the FE's wsUrl()
      // appends both). `authorizeWsUpgrade` verifies the JWT AND the caller's
      // membership of the claimed workspace in one shot — Express middleware
      // doesn't run on the upgrade so this is the only place to gate it. The
      // returned ctx is passed to every WS service so per-event filtering can
      // scope to the caller's workspace without re-verifying.
      const db = this.container.get<Database>(TYPES.DatabaseConnection);
      this.server.on('upgrade', (request, socket, head) => {
        (async () => {
          const url = new URL(request.url!, `http://${request.headers.host}`);
          // Device-mode browser unit dials in with a pairing code + relay token (NOT a user JWT) —
          // handle BEFORE authorizeWsUpgrade, which is user-JWT-only (BROWSER-EXTENSION-RELAY §3).
          if (BrowserRelayWebSocketService.matchesUnitPath(url.pathname)) {
            browserRelayWebSocketService.handleUnitUpgrade(request, socket, head);
            return;
          }
          const ctx = await authorizeWsUpgrade(request, db);
          if (!ctx) {
            // Device-path rejections are otherwise invisible (silent socket.destroy) — surface them so a
            // failing browser-relay handshake is diagnosable. Cause is almost always an expired/invalid
            // extension token, a missing ?workspaceId=, or the user not being a member of that workspace.
            if (BrowserRelayWebSocketService.matchesDevicePath(url.pathname)) {
              const hasToken = Boolean(url.searchParams.get('token')) || /aw_at=/.test(request.headers.cookie ?? '');
              bootLogger.warn('ws.browser-relay.device.upgrade.rejected', {
                reason: 'authorizeWsUpgrade returned null (expired/invalid token, missing workspaceId, or not a member)',
                hadToken: hasToken,
                workspaceId: url.searchParams.get('workspaceId') ?? null,
              });
            }
            socket.destroy();
            return;
          }
          // Bind operatorContext for the upgrade-time + async-tail of each WS
          // handler. The gateway's request-path methods (globalChannel, getChannel,
          // listChannels, sendMessage, …) read workspaceId + principalId via
          // currentOperator() — the HTTP path already wraps next() in
          // operatorContext.run (above). Without this mirror on the upgrade path
          // `getChannel('global')` throws "workspaceId required for subject" and
          // the `.catch(() => null)` in AgentChannelWebSocketService.handleUpgrade
          // silently destroys the socket — observable as ws://…/channels/global/
          // stream failing to upgrade on a workspace the caller IS a member of.
          // ws library copies the listener context onto the spawned WebSocket
          // closure, so per-message handlers inherit it for free.
          operatorContext.run(
            {
              principalId: ctx.principalId,
              // principalName is display-only in the gateway (used as createdBy /
              // attribution on lazy-create paths). userId is the auth.users.id
              // for humans; agents fall back to the principal id so the field is
              // always populated.
              principalName: ctx.userId ?? ctx.principalId,
              workspaceId: ctx.workspaceId,
            },
            () => {
              // Terminal session stream
              if (url.pathname.match(/^\/api\/sandbox\/sessions\/[^\/]+\/terminal$/)) {
                websocketService.handleUpgrade(request, socket, head, ctx);
              // Global event-trace stream (exact path — must precede the activity regex)
              } else if (AgentEventsWebSocketService.matchesPath(url.pathname)) {
                agentEventsWebSocketService.handleUpgrade(request, socket, head, ctx);
              // Agent live-activity stream
              } else if (AgentActivityWebSocketService.matchesPath(url.pathname)) {
                agentActivityWebSocketService.handleUpgrade(request, socket, head, ctx);
              // Wave D — channel-scoped activity stream (server-side multiplex
              // of N per-agent sockets into ONE per-channel socket). Sits
              // alongside the per-agent endpoint above; the frontend chooses
              // which to use via useChannelTimeline.
              } else if (AgentChannelActivityWebSocketService.matchesPath(url.pathname)) {
                agentChannelActivityWebSocketService.handleUpgrade(request, socket, head, ctx);
              // Channel transcript stream
              } else if (AgentChannelWebSocketService.matchesPath(url.pathname)) {
                agentChannelWebSocketService.handleUpgrade(request, socket, head, ctx);
              // Workspace live-change stream (IDE tree auto-refresh)
              } else if (WorkspaceWatchWebSocketService.matchesPath(url.pathname)) {
                workspaceWatchWebSocketService.handleUpgrade(request, socket, head, ctx);
              // Browser Extension Relay — the user's extension (device end), user-JWT authenticated.
              } else if (BrowserRelayWebSocketService.matchesDevicePath(url.pathname)) {
                browserRelayWebSocketService.handleDeviceUpgrade(request, socket, head, ctx);
              } else {
                socket.destroy();
              }
            },
          );
        })().catch(() => socket.destroy());
      });
      // Orphan-session sweeper — keep `sandbox.sandbox_sessions` aligned with
      // Docker reality so a crash/restart doesn't leave the UI showing
      // "Active" against a vanished container. Boot scan + 5-min periodic;
      // fail-CLOSED on Docker errors (see OrphanSessionSweeper header).
      // Down-stream `StuckAgentReconciler` in workspaces-api picks up the
      // now-terminated session and re-fires `agents-api /_s2s/start`.
      try {
        const sweeper = new OrphanSessionSweeper(
          this.container.get<DockerContainerService>(TYPES.DockerService),
          bootLogger,
        );
        sweeper.start();
      } catch (err) {
        bootLogger.warn('orphan-session sweeper boot skipped', { err: err instanceof Error ? err.message : String(err) });
      }
      // HTTP keep-alive tuning — Node defaults are keepAliveTimeout=5s /
       // headersTimeout=60s, which closes idle connections every 5 s. Browsers
       // polling at the chat cadence (4–10 s) keep hitting the timeout right at
       // the polling interval, paying TCP+TLS reconnect cost on every poll. 65 s
       // outlives the common ALB/Cloudflare idle window (60 s) so the upstream
       // never closes us first; `headersTimeout` must EXCEED `keepAliveTimeout`
       // per Node's documented invariant.
       this.server.keepAliveTimeout = 65_000;
       this.server.headersTimeout = 66_000;
       // Start HTTP server with error handling
       // D-PROV-2 (PROVISIONING-LIFECYCLE.md §2) — fail-fast env validation.
       assertServiceEnv({
         service: 'runtime-api',
         // NATS_OPERATOR_SEED is workspaces-api's (it mints accounts); runtime
         // does not carry it in prod. DB via POSTGRES_*. Verified prod 2026-06-02.
         vars: [
           { name: 'JWT_PUBLIC_KEY', requiredInDeployed: true },
           { name: 'NATS_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
           { name: 'WORKSPACES_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
           { name: 'RUNTIME_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
           { name: 'ALLOWED_ORIGINS', requiredInDeployed: true },
           { name: 'AGENTS_API_URL', requiredInDeployed: true, noLocalhostInDeployed: true },
           { name: 'PREVIEW_URL_TEMPLATE_HOST', noLocalhostInDeployed: true },
         ],
       });

       this.server.listen(this.port, '0.0.0.0', () => {
        bootLogger.info(`🚀 Sandbox Service running on port ${this.port}`);
        bootLogger.info(`📱 Terminal Interface: http://localhost:${this.port}`);
        bootLogger.info(`🔍 Health Check: http://localhost:${this.port}/health`);
        bootLogger.info(`📡 API Endpoint: http://localhost:${this.port}/api/sandbox/sessions`);
        bootLogger.info('');
        bootLogger.info('✅ State-of-the-art terminal system ready!');
        bootLogger.info('🏗️ Universal Architecture Standard TypeScript compliance active');
      });
      this.server.on('error', (error: any) => {
        bootLogger.error('❌ Server error:', error);
        if (error.code === 'EADDRINUSE') {
          bootLogger.error(`❌ Port ${this.port} is already in use`);
        }
        process.exit(1);
      });
    } catch (error) {
      bootLogger.error('❌ Failed to start Sandbox Service:', error);
      process.exit(1);
    }
  }
  getApp(): Application {
    return this.app;
  }
}
// Start the service
if (require.main === module) {
  const service = new SandboxService();
  service.start();
}
