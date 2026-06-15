// Universal Architecture Standard - Dependency Injection Container
import path from 'path';

import { Database, MigrationRunner, bindAuthzInvalidateListener, bindKillswitchInvalidateListener, getKillswitch, invalidateKillswitchCache, createLogger, wireEntitlementProvider, type Logger } from '@nomik/platform';
import appConfig from '../../config/environment';
import { DockerContainerService } from '../../infrastructure/docker/DockerContainerService';
import { DockerPtyService } from '../../infrastructure/pty/DockerPtyService';
import { TerminalWebSocketService } from '../../infrastructure/websocket/TerminalWebSocketService';
import { AgentActivityWebSocketService } from '../../infrastructure/websocket/AgentActivityWebSocketService';
import { AgentChannelActivityWebSocketService } from '../../infrastructure/websocket/AgentChannelActivityWebSocketService';
import { AgentChannelWebSocketService } from '../../infrastructure/websocket/AgentChannelWebSocketService';
import { AgentEventsWebSocketService } from '../../infrastructure/websocket/AgentEventsWebSocketService';
import { WorkspaceWatchWebSocketService } from '../../infrastructure/websocket/WorkspaceWatchWebSocketService';
import { createNatsConnectionProvider } from '../../infrastructure/messaging/natsProviderFactory';
import type { NatsConnectionProvider } from '../../infrastructure/messaging/NatsConnectionProvider';
import { NatsAgentMessagingGateway } from '../../infrastructure/messaging/NatsAgentMessagingGateway';
import { CostCapHardSubscriber } from '../../infrastructure/messaging/CostCapHardSubscriber';
import { ChannelStore } from '../../infrastructure/messaging/ChannelStore';
import { PostgresSandboxSessionRepository } from '../../infrastructure/repositories/PostgresSandboxSessionRepository';
import { PostgresSandboxRepository } from '../../infrastructure/repositories/PostgresSandboxRepository';
import { PostgresHireRepository } from '../../infrastructure/repositories/PostgresHireRepository';
import { InMemorySandboxSessionRepository } from '../../infrastructure/repositories/InMemorySandboxSessionRepository';
import { InMemorySandboxRepository } from '../../infrastructure/repositories/InMemorySandboxRepository';

import { CreateSessionUseCase } from '../../application/usecases/CreateSession/CreateSessionUseCase';
import { RecreateAgentUseCase } from '../../application/usecases/RecreateAgent/RecreateAgentUseCase';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import { RequestHireUseCase } from '../../application/usecases/RequestHire/RequestHireUseCase';
import { ResolveHireUseCase } from '../../application/usecases/ResolveHire/ResolveHireUseCase';
import { HireFlowCoordinator } from '../../application/hire/HireFlowCoordinator';
import { KvBucketFactory } from '../../infrastructure/messaging/KvBucketFactory';
import { WidgetDraftStore } from '../../infrastructure/messaging/WidgetDraftStore';
import { NatsHireEventPublisher } from '../../infrastructure/messaging/NatsHireEventPublisher';
import { HireMaterializer } from '../../infrastructure/messaging/HireMaterializer';
import { HireBlockedHandler } from '../../infrastructure/messaging/HireBlockedHandler';
import { AgentsApiHireHttpClient } from '../../infrastructure/http/AgentsApiHireHttpClient';
import { AgentsApiAdminHttpClient } from '../../infrastructure/http/AgentsApiAdminHttpClient';
import { HttpAgentsApiRuntimeConfigClient } from '../../infrastructure/http/AgentsApiRuntimeConfigClient';
import { HireController } from '../../presentation/controllers/HireController';

import { WorkspaceFileService } from '../../infrastructure/fs/WorkspaceFileService';
import { ContainerFileService } from '../../infrastructure/fs/ContainerFileService';
import { WorkspaceVaultReader } from '../../infrastructure/vault/WorkspaceVaultReader';
import { WorkspaceGateReader } from '../../infrastructure/vault/WorkspaceGateReader';
import { OperatorContextPrefsReader } from '../../infrastructure/contextPrefs/OperatorContextPrefsReader';
import { AnthropicWifExchanger } from '../../infrastructure/auth/AnthropicWifExchanger';
import { VertexWifExchanger } from '../../infrastructure/auth/VertexWifExchanger';
import { AgentJwtMinter } from '../../infrastructure/auth/AgentJwtMinter';
import { AGENT_WORKSPACE_RESOLVER } from '../../config/AgentWorkspaceResolver';
import { SandboxSessionController } from '../../presentation/controllers/SandboxSessionController';
import { AgentMessagingController } from '../../presentation/controllers/AgentMessagingController';
import { RuntimeBuildController } from '../../presentation/controllers/RuntimeBuildController';
import { RuntimeBuildService } from '../../infrastructure/messaging/RuntimeBuildService';
import { FileSystemController } from '../../presentation/controllers/FileSystemController';

// Spec §3 — symbol-keyed service identifiers. One entry per `this.services.set(...)`
// call in initialize(). The Symbol.for(...) argument is the ORIGINAL camelCase key
// (so resolution semantics are unchanged); the property name is PascalCase.
export const TYPES = {
  Logger: Symbol.for('logger'),
  DatabaseConnection: Symbol.for('databaseConnection'),
  MigrationRunner: Symbol.for('migrationRunner'),
  DockerService: Symbol.for('dockerService'),
  PtyService: Symbol.for('ptyService'),
  SessionRepository: Symbol.for('sessionRepository'),
  SandboxRepository: Symbol.for('sandboxRepository'),
  WebsocketService: Symbol.for('websocketService'),
  NatsConnectionProvider: Symbol.for('workspaceNatsPool'),
  ChannelStore: Symbol.for('channelStore'),
  RuntimeBuildService: Symbol.for('runtimeBuildService'),
  HireRepository: Symbol.for('hireRepository'),
  KvBucketFactory: Symbol.for('kvBucketFactory'),
  HireEventPublisher: Symbol.for('hireEventPublisher'),
  AgentsApiHireClient: Symbol.for('agentsApiHireClient'),
  AgentsApiRuntimeConfigClient: Symbol.for('agentsApiRuntimeConfigClient'),
  RequestHireUseCase: Symbol.for('requestHireUseCase'),
  ResolveHireUseCase: Symbol.for('resolveHireUseCase'),
  HireFlowCoordinator: Symbol.for('hireFlowCoordinator'),
  AgentJwtMinter: Symbol.for('agentJwtMinter'),
  AgentMessagingGateway: Symbol.for('agentMessagingGateway'),
  CostCapHardSubscriber: Symbol.for('costCapHardSubscriber'),
  AgentsApiAdminClient: Symbol.for('agentsApiAdminClient'),
  AgentMessagingAppService: Symbol.for('agentMessagingAppService'),
  AgentActivityWebSocketService: Symbol.for('agentActivityWebSocketService'),
  AgentChannelActivityWebSocketService: Symbol.for('agentChannelActivityWebSocketService'),
  AgentChannelWebSocketService: Symbol.for('agentChannelWebSocketService'),
  AgentEventsWebSocketService: Symbol.for('agentEventsWebSocketService'),
  WorkspaceWatchWebSocketService: Symbol.for('workspaceWatchWebSocketService'),
  AnthropicWifExchanger: Symbol.for('anthropicWifExchanger'),
  VertexWifExchanger: Symbol.for('vertexWifExchanger'),
  VaultReader: Symbol.for('vaultReader'),
  GateReader: Symbol.for('gateReader'),
  CreateSessionUseCase: Symbol.for('createSessionUseCase'),
  RecreateAgentUseCase: Symbol.for('recreateAgentUseCase'),
  SessionController: Symbol.for('sessionController'),
  AgentMessagingController: Symbol.for('agentMessagingController'),
  RuntimeBuildController: Symbol.for('runtimeBuildController'),
  FileSystemController: Symbol.for('fileSystemController'),
  HireController: Symbol.for('hireController'),
  HireMaterializer: Symbol.for('hireMaterializer'),
  HireBlockedHandler: Symbol.for('hireBlockedHandler'),
} as const;

export class DIContainer {
  private services = new Map<symbol, unknown>();
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // P0.5: shared structured logger for every class this container wires up.
    // server.ts already creates its own bootLogger from the same factory; both
    // resolve to the same {service:'runtime-api'} tag + JSON shape because
    // createLogger is deterministic over (service, level, env).
    const bootLogger: Logger = createLogger({ service: 'runtime-api' });
    this.services.set(TYPES.Logger, bootLogger);

    bootLogger.info('🔧 Initializing Universal Architecture container...');

    // Infrastructure Layer - Database (config/*.yaml via appConfig — boot-time
    // config per the layering rule; local dev overrides in config/local.yaml).
    const databaseConnection = new Database({
      host: appConfig.database.host,
      port: appConfig.database.port,
      database: appConfig.database.database,
      user: appConfig.database.user,
      password: appConfig.database.password,
      searchPath: appConfig.database.searchPath,
      url: appConfig.database.url,
      // D50: primary (request-path) pool — assert least-privilege so FORCE RLS engages.
      assertLeastPrivilege: true,
    }, bootLogger);
    this.services.set(TYPES.DatabaseConnection, databaseConnection);

    // D50: migrations need DDL (CREATE TABLE/SCHEMA) which the least-privilege runtime role
    // lacks (`permission denied for schema sandbox`). Run them on a SUPERUSER connection —
    // same fallback chain as seed-templates. When no superuser URL is configured (dev/local,
    // where the runtime role is already superuser), fall back to the runtime pool.
    const migrationUrl = process.env.MIGRATION_DATABASE_URL || process.env.SUPERUSER_DATABASE_URL;
    const migrationConnection = migrationUrl
      ? new Database({
          host: appConfig.database.host,
          port: appConfig.database.port,
          database: appConfig.database.database,
          user: appConfig.database.user,
          password: appConfig.database.password,
          url: migrationUrl,
        }, bootLogger)
      : databaseConnection;
    const migrationRunner = new MigrationRunner(migrationConnection, path.join(__dirname, '../../../migrations'));
    this.services.set(TYPES.MigrationRunner, migrationRunner);

    // Infrastructure Layer - External Services
    // db injected so containerService can mint per-agent NATS user creds at
    // session-create (PR4 P3 phase 2c — worker boots with NATS_CREDS, not token).
    const dockerService = new DockerContainerService(undefined, databaseConnection);
    this.services.set(TYPES.DockerService, dockerService);

    const ptyService = new DockerPtyService(bootLogger);
    this.services.set(TYPES.PtyService, ptyService);

    // Infrastructure Layer - Repositories.
    // PostgreSQL is required. In-memory repos exist for tests ONLY and are
    // opt-in via USE_IN_MEMORY/MOCK_MODE — never a silent fallback (a silent
    // fallback hides schema drift and pretends to persist).
    let sessionRepository: any;
    let sandboxRepository: any;

    const useInMemory = process.env.MOCK_MODE === 'true' || process.env.USE_IN_MEMORY === 'true';

    if (useInMemory) {
      bootLogger.warn('📦 USE_IN_MEMORY/MOCK_MODE set — using in-memory repositories (tests only, no persistence)');
      sessionRepository = new InMemorySandboxSessionRepository();
      sandboxRepository = new InMemorySandboxRepository();
    } else {
      const isConnected = await databaseConnection.testConnection();
      if (!isConnected) {
        throw new Error(
          'Database connection failed — runtime-api requires PostgreSQL. ' +
          'Check the DB_* env vars, or set USE_IN_MEMORY=true for tests.'
        );
      }
      bootLogger.info('🗄️ Using PostgreSQL repositories');
      sessionRepository = new PostgresSandboxSessionRepository(databaseConnection);
      sandboxRepository = new PostgresSandboxRepository(databaseConnection);
      // Subscribe to fleet-wide authz + killswitch cache invalidations (PG
      // LISTEN/NOTIFY) so a membership/killswitch mutation published by
      // workspaces-api propagates to this process's LRUs in <10ms instead of
      // 60s / 30s TTL. See Database.subscribeAuthzInvalidate.
      await bindAuthzInvalidateListener(databaseConnection).catch((err) => {
        bootLogger.warn?.('authz invalidate LISTEN bind failed (non-fatal — falls back to TTL)', { error: String(err?.message || err) });
      });
      await bindKillswitchInvalidateListener(databaseConnection).catch((err) => {
        bootLogger.warn?.('killswitch invalidate LISTEN bind failed (non-fatal — falls back to TTL)', { error: String(err?.message || err) });
      });
      // Seam A — install the quota tier authority. OSS: no-op (unlimited default);
      // Cloud: billing-backed StripeEntitlementProvider from ee/entitlements.
      await wireEntitlementProvider();
    }

    this.services.set(TYPES.SessionRepository, sessionRepository);
    this.services.set(TYPES.SandboxRepository, sandboxRepository);

    // Infrastructure Layer - WebSocket (initialize later with server)
    const websocketService = new TerminalWebSocketService(sessionRepository, ptyService, bootLogger);
    this.services.set(TYPES.WebsocketService, websocketService);

    // Infrastructure Layer - Agent Messaging Bridge (NATS JetStream, federated per workspace).
    // Each workspace has its OWN NATS account; the pool lazily opens a connection (authenticated
    // with the workspace's account-signed user creds) on first use and caches it for the process
    // lifetime.
    const workspaceNatsPool: NatsConnectionProvider = createNatsConnectionProvider(databaseConnection, appConfig.nats.url);
    this.services.set(TYPES.NatsConnectionProvider, workspaceNatsPool);

    // CHAT-LEAK fix — ChannelStore is now per-workspace NATS KV (not the
    // pre-fix global JSON file). It needs the pool to resolve each
    // workspace's account-scoped CHAT_META bucket; no eager load step (per-
    // workspace data is lazy-fetched on first access + hydrated on each
    // workspace's bootstrap callback).
    const channelStore = new ChannelStore(workspaceNatsPool);
    this.services.set(TYPES.ChannelStore, channelStore);

    // AGENT-RUNTIME-IMAGE-VERSIONING.md §8 — drift cache. Refresh on boot (the
    // resolver reads the local `$AGENT_RUNTIME_IMAGE` so a stale image just
    // logs a warning and disables the surface — no boot blocker). The gateway
    // wires the onChange handler below, so the refresh-after-build flow fans
    // out `latest_image_updated` to every connected workspace-web client.
    const runtimeBuildService = new RuntimeBuildService(dockerService);
    this.services.set(TYPES.RuntimeBuildService, runtimeBuildService);

    // G-MSG-T3 — hire/jwt chain constructed BEFORE the gateway so they
    // ctor-inject directly. Round-9 verified there's NO actual DI cycle:
    // HireFlowCoordinator + AgentJwtMinter neither import nor transitively
    // depend on the gateway. The previous version used setHireFlow +
    // setAgentTokenMinter setters to dodge a hypothetical cycle that was
    // never real.
    const hireRepository = new PostgresHireRepository(databaseConnection);
    this.services.set(TYPES.HireRepository, hireRepository);
    const kvBucketFactory = new KvBucketFactory(workspaceNatsPool);
    this.services.set(TYPES.KvBucketFactory, kvBucketFactory);
    // APPROVAL-SOTA ⑤ — ONE ledger. The hire use cases no longer touch a KV approval
    // repository (the PG action_approval row, owned by workspaces-api, is the sole ledger).
    const hireEventPublisher = new NatsHireEventPublisher(workspaceNatsPool);
    this.services.set(TYPES.HireEventPublisher, hireEventPublisher);
    const agentsApiHireClient = new AgentsApiHireHttpClient(appConfig.peers.agentsApiUrl);
    this.services.set(TYPES.AgentsApiHireClient, agentsApiHireClient);
    const agentsApiRuntimeConfigClient = new HttpAgentsApiRuntimeConfigClient(appConfig.peers.agentsApiUrl);
    this.services.set(TYPES.AgentsApiRuntimeConfigClient, agentsApiRuntimeConfigClient);
    const requestHireUseCase = new RequestHireUseCase(hireRepository, hireEventPublisher);
    this.services.set(TYPES.RequestHireUseCase, requestHireUseCase);
    const resolveHireUseCase = new ResolveHireUseCase(hireRepository, agentsApiHireClient, hireEventPublisher);
    this.services.set(TYPES.ResolveHireUseCase, resolveHireUseCase);
    const hireFlowCoordinator = new HireFlowCoordinator(requestHireUseCase, resolveHireUseCase);
    this.services.set(TYPES.HireFlowCoordinator, hireFlowCoordinator);
    // WS6 Phase 2 — agent JWT minter for the in-container MCP→workspaces-api
    // knowledge HTTP calls. Reads identity.principals + auth.jwt_keys; signs
    // with the same RS256 keyring accounts-api uses.
    const agentJwtMinter = new AgentJwtMinter(databaseConnection, bootLogger);
    this.services.set(TYPES.AgentJwtMinter, agentJwtMinter);

    // AGENT-RUNTIME-IMAGE-VERSIONING.md §6.3 + §8 — sandbox repository for the
    // per-sandbox image-identity lookup; latestImageProvider for the drift surface.
    const agentMessagingGateway = new NatsAgentMessagingGateway(workspaceNatsPool, sessionRepository, channelStore, dockerService, ptyService, databaseConnection, hireFlowCoordinator, agentJwtMinter, sandboxRepository, runtimeBuildService);
    this.services.set(TYPES.AgentMessagingGateway, agentMessagingGateway);

    // MESSAGING-DELIVERY-AUDIT §F1 — mirror the killswitch transition into the per-workspace
    // AGENT_KILLSWITCH KV (single key `paused`). subscribeAuthzInvalidate is multi-subscriber, so this
    // composes with the cache-invalidate bind above (PG path only — LISTEN needs a real connection).
    // We invalidate the cache ourselves first (order-independent vs that subscriber), re-read fresh
    // state, and write the KV. The in-sandbox worker SEEDS from this KV at boot and WATCHES it live, so
    // its dispatch-loop pause gate is authoritative across EVERY boot path (the ephemeral control plane
    // can't reach a worker that boots after the change). Single writer here ⇒ no consistency race;
    // Postgres `killswitch_at` stays the system of record. Non-fatal (relay-side paused_drop guards
    // output regardless); fires only on killswitch CHANGES.
    if (!useInMemory) {
      await databaseConnection.subscribeAuthzInvalidate((kind: string, payload: any) => {
        if (kind !== 'killswitch' || typeof payload?.workspaceId !== 'string') return;
        const wsId = payload.workspaceId;
        invalidateKillswitchCache(wsId);
        void (async () => {
          // MUST read inside the workspace RLS scope — this LISTEN handler has no request context, and
          // under the D50 least-privilege app role + FORCE RLS a context-less SELECT on
          // workspace.workspaces returns ZERO rows ⇒ getKillswitch→null ⇒ we'd always mirror 'false'
          // (the killswitch would never reach the fleet). runInWorkspace binds app.current_workspace.
          const ks = await databaseConnection.runInWorkspace({ workspaceId: wsId }, () => getKillswitch(databaseConnection, wsId)).catch(() => null);
          const kv = await kvBucketFactory.killswitch(wsId);
          await kv.put('paused', new TextEncoder().encode(ks?.paused ? 'true' : 'false'));
        })().catch((err) => bootLogger.warn?.('killswitch KV mirror failed (non-fatal)', { error: String((err as Error)?.message || err) }));
      }).catch((err: unknown) => bootLogger.warn?.('killswitch KV bind failed (non-fatal)', { error: String((err as Error)?.message || err) }));
    }

    // INCIDENT-2026-05-29-SANDBOX-RESTART-LOOP follow-up — wire the eager-bootstrap
    // hook: dockerService.createContainer triggers pool.get(workspaceId), which fires
    // every registered onFirstOpen callback (gateway.bootstrapWorkspace among them)
    // BEFORE the sandbox starts. Must run AFTER the gateway constructor so its
    // onFirstOpen registration is in place when dockerService starts using the pool.
    dockerService.setWorkspaceNatsPool(workspaceNatsPool);

    // Wire the drift broadcast: when the build service's cached digest flips
    // (post-rebuild), fan out `latest_image_updated` so workspace-web invalidates
    // every agent's profile cache and re-renders `runtime.isLatest`.
    runtimeBuildService.on('change', (next) => agentMessagingGateway.broadcastLatestImageUpdated(next));
    // Fire-and-forget initial inspect — failure logs a warning, doesn't block boot.
    void runtimeBuildService.refresh();
    // Periodic re-inspect so a local `rebuild-recreate.sh` (which can't easily
    // post an authenticated /refresh from a dev shell) still flips the badge
    // within ~60s. No-op when the digest is unchanged. Marginal cost (one
    // local docker inspect per minute).
    const refreshInterval = setInterval(() => { void runtimeBuildService.refresh(); }, 60_000);
    refreshInterval.unref?.(); // don't block process exit on the interval

    // Install the per-workspace bootstrap callback. The pool runs it the first time each workspace
    // opens — no eager connect (workspaces with no traffic stay dormant). Best-effort: a NATS
    // outage shouldn't block startup; agent messaging endpoints will 503 until the broker is back.
    try {
      await agentMessagingGateway.start();
    } catch (error) {
      bootLogger.warn('⚠️ NATS bridge bootstrap failed - agent messaging endpoints will return 503', error);
    }

    // WS3 — cap-hard → pauseWorkspaceAgents bridge. Subscribes to
    // cost.cap.hard.<wsId> on every workspace's NATS connection and calls
    // gateway.pauseWorkspaceAgents on each event. workspaces-api/modules/cost
    // is the publisher (CostConsumer evaluates caps + emits envelopes). Fire-
    // and-forget at boot; per-workspace attach failures are logged.
    const costCapHardSubscriber = new CostCapHardSubscriber(
      databaseConnection,
      workspaceNatsPool,
      agentMessagingGateway,
      bootLogger
    );
    this.services.set(TYPES.CostCapHardSubscriber, costCapHardSubscriber);
    void costCapHardSubscriber.start().catch((e) => {
      bootLogger.error('cap-hard subscriber failed to start', { error: e?.message || String(e) });
    });

    const agentsApiAdminClient = new AgentsApiAdminHttpClient(appConfig.peers.agentsApiUrl);
    this.services.set(TYPES.AgentsApiAdminClient, agentsApiAdminClient);
    const widgetDraftStore = new WidgetDraftStore(kvBucketFactory);
    const agentMessagingAppService = new AgentMessagingAppService(agentMessagingGateway, agentsApiAdminClient, widgetDraftStore);
    this.services.set(TYPES.AgentMessagingAppService, agentMessagingAppService);

    const agentActivityWebSocketService = new AgentActivityWebSocketService(agentMessagingAppService);
    this.services.set(TYPES.AgentActivityWebSocketService, agentActivityWebSocketService);

    // Wave D — channel-scoped activity WS (per-channel multiplex, replaces N
    // per-agent client sockets with ONE). Lives alongside the per-agent endpoint;
    // both routes are wired in server.ts so the rollout can be additive.
    const agentChannelActivityWebSocketService = new AgentChannelActivityWebSocketService(agentMessagingAppService);
    this.services.set(TYPES.AgentChannelActivityWebSocketService, agentChannelActivityWebSocketService);

    const agentChannelWebSocketService = new AgentChannelWebSocketService(agentMessagingAppService);
    this.services.set(TYPES.AgentChannelWebSocketService, agentChannelWebSocketService);

    const agentEventsWebSocketService = new AgentEventsWebSocketService(agentMessagingAppService);
    this.services.set(TYPES.AgentEventsWebSocketService, agentEventsWebSocketService);

    const workspaceWatchWebSocketService = new WorkspaceWatchWebSocketService();
    this.services.set(TYPES.WorkspaceWatchWebSocketService, workspaceWatchWebSocketService);

    // Application Layer - Use Cases
    // WS-ISO bullet #4 + WS-CONNECTORS-LLM — per-workspace provider keys via
    // the connector_binding precedence walk. Phase 5b: Anthropic WIF mode
    // routes through AnthropicWifExchanger for per-session jwt-bearer token
    // exchange against api.anthropic.com/v1/oauth/token.
    const anthropicWifExchanger = new AnthropicWifExchanger(databaseConnection, bootLogger);
    this.services.set(TYPES.AnthropicWifExchanger, anthropicWifExchanger);
    // Phase 5c — Vertex WIF (Google STS + SA impersonation 2-hop).
    const vertexWifExchanger = new VertexWifExchanger(databaseConnection, bootLogger);
    this.services.set(TYPES.VertexWifExchanger, vertexWifExchanger);
    const vaultReader = new WorkspaceVaultReader(databaseConnection, anthropicWifExchanger, vertexWifExchanger);
    this.services.set(TYPES.VaultReader, vaultReader);
    // ORACLE-UNIFICATION + WS-CONNECTORS-LLM — reads workspace.fleet_status (specialist gate) and
    // workspace.oracle_quota (oracle gate) at session-create time.
    const gateReader = new WorkspaceGateReader(databaseConnection);
    this.services.set(TYPES.GateReader, gateReader);
    // D45 — resolves the operator's context-prefs from workspace.workspace_members so they're injected
    // into the sandbox as OPERATOR_CONTEXT_PREFS_JSON at session-create (the worker already consumes it).
    const operatorPrefsReader = new OperatorContextPrefsReader(databaseConnection, bootLogger);
    const createSessionUseCase = new CreateSessionUseCase(
      sandboxRepository,
      sessionRepository,
      dockerService,
      ptyService,
      `http://localhost:${process.env.PORT || 3104}`,
      vaultReader,
      gateReader,
      agentJwtMinter,
      bootLogger,
      // Sandbox-FORWARDED URLs (injected into the container env — a container's
      // localhost is itself, so these are the reach-the-host values in dev).
      appConfig.sandbox.workspacesApiUrl,
      appConfig.sandbox.runtimeApiUrl,
      agentsApiRuntimeConfigClient,
      operatorPrefsReader,
    );
    this.services.set(TYPES.CreateSessionUseCase, createSessionUseCase);
    // WS7: the legacy `setCreateSessionUseCase` setter is gone — runtime no
    // longer mints unowned agents. Org-growth (hires) routes through agents-
    // api `POST /v1/agents` (workspace-scoped + Nomik-authored + gated).

    const recreateAgentUseCase = new RecreateAgentUseCase(
      sessionRepository,
      dockerService,
      ptyService,
      createSessionUseCase,
      agentMessagingAppService,
      databaseConnection,
    );
    this.services.set(TYPES.RecreateAgentUseCase, recreateAgentUseCase);

    // Presentation Layer - Controllers
    const sessionController = new SandboxSessionController(
      createSessionUseCase,
      sessionRepository,
      websocketService,
      dockerService,
      ptyService,
      channelStore,
      recreateAgentUseCase,
      bootLogger
    );
    this.services.set(TYPES.SessionController, sessionController);

    const agentMessagingController = new AgentMessagingController(agentMessagingAppService, bootLogger);
    this.services.set(TYPES.AgentMessagingController, agentMessagingController);

    const runtimeBuildController = new RuntimeBuildController(runtimeBuildService);
    this.services.set(TYPES.RuntimeBuildController, runtimeBuildController);

    // Workspace IDE file API (host-bind fs, scoped + traversal-guarded).
    const fileSystemController = new FileSystemController(new WorkspaceFileService(), new ContainerFileService(dockerService));
    this.services.set(TYPES.FileSystemController, fileSystemController);

    // Hire lifecycle (PR1) — HireController + HireMaterializer wire on top
    // of the use cases + gateways constructed earlier (above L161 — the
    // gateway needs hireFlowCoordinator + agentJwtMinter at ctor time per
    // G-MSG-T3).
    const hireController = new HireController(hireRepository, databaseConnection);
    this.services.set(TYPES.HireController, hireController);

    // KV watcher: materializes HireRequest aggregates from hire-flagged
    // approvals written by mcp-agent-server. start() registers its bootstrap
    // on the pool — fires per-workspace on first NATS connection open.
    const hireMaterializer = new HireMaterializer(workspaceNatsPool, requestHireUseCase, databaseConnection, hireFlowCoordinator);
    this.services.set(TYPES.HireMaterializer, hireMaterializer);
    hireMaterializer.start();
    // APPROVAL-SOTA ⑤ — the NDB-0 KV→PG backfill is RETIRED. There are no KV approval
    // writers left (the hire flow + every gate write PG only), so the legacy AGENT_APPROVALS
    // bucket has nothing to drain; the KvApprovalRepository + read-shadow are deleted.

    // PR4.1 — emit a card.connect into the originating channel whenever a
    // hire blocks on a missing LLM provider. Subscribes per-workspace via
    // the pool's onFirstOpen, listens on `t.<wsId>.hire.*.BLOCKED_FLEET_DORMANT`.
    // Replaces the prompt-engineered "PLEASE call oracle.suggest_connector"
    // instruction the gateway used to stuff into the inbox text.
    const hireBlockedHandler = new HireBlockedHandler(workspaceNatsPool);
    this.services.set(TYPES.HireBlockedHandler, hireBlockedHandler);
    hireBlockedHandler.start();

    // FIX-2 F-HIGH-1: hydrate the agentId→workspaceId resolver from the AUTHORITATIVE
    // source — agent.agents.workspace_id (set-once at agent create, cross-schema
    // visible because WS-ISO consolidated all domains into agentworkspace_auth).
    // The previous source (sandbox_sessions latest-row) only covered agents that
    // had ever opened a session, so cold-start file reads for agents-without-sessions
    // fell back to the legacy flat path and bled cross-tenant. The resolver also
    // gets the DB handle so any cache miss runs a single-row PG lookup (60s TTL)
    // instead of silently returning undefined.
    AGENT_WORKSPACE_RESOLVER.setDatabase(databaseConnection);
    try {
      // agent.all_agent_workspace_links is a SECURITY DEFINER PL/pgSQL helper
      // (agents-api migration 010) that bypasses FORCE'd RLS on agent.agents.
      // The resolver runs OUTSIDE any per-request workspace context, so a direct
      // SELECT against agent.agents would return zero rows under RLS.
      const r = await databaseConnection.query<{ agent_id: string; workspace_id: string }>(
        'SELECT * FROM agent.all_agent_workspace_links()',
      );
      AGENT_WORKSPACE_RESOLVER.bulkLoad(
        r.rows.map((row: { agent_id: string; workspace_id: string }) => ({ agentId: row.agent_id, workspaceId: row.workspace_id })),
      );
      bootLogger.info(`✅ AGENT_WORKSPACE_RESOLVER hydrated from agent.agents (${r.rows.length} rows)`);
    } catch (error) {
      bootLogger.warn('⚠️ Could not hydrate agent→workspace resolver — async getOrLoad will fall back to per-call PG lookup', error);
    }

    this.initialized = true;
    bootLogger.info('✅ Universal Architecture container initialized with dependency injection');
  }

  // Spec §3 — single generic resolver. Every consumer resolves a service by its
  // symbol id (TYPES.X) with an explicit type argument; the per-type getters are gone.
  get<T>(id: symbol): T {
    const service = this.services.get(id);
    if (!service) {
      throw new Error(`Service '${id.description ?? String(id)}' not found in container`);
    }
    return service as T;
  }

  // Graceful-shutdown teardown — moved verbatim (and in the same order) from
  // server.ts's installGracefulShutdown onDrain. The HTTP listener is freed by
  // the platform helper FIRST; this drains the WebSocket services, NATS gateway
  // (awaits in-flight ack/nak/DLQ), the per-workspace NATS pool, the PTY
  // sessions, and the DB pool — in that exact order.
  async shutdown(): Promise<void> {
    this.get<TerminalWebSocketService>(TYPES.WebsocketService).close();
    this.get<AgentActivityWebSocketService>(TYPES.AgentActivityWebSocketService).close();
    this.get<AgentChannelActivityWebSocketService>(TYPES.AgentChannelActivityWebSocketService).close();
    this.get<AgentChannelWebSocketService>(TYPES.AgentChannelWebSocketService).close();
    this.get<AgentEventsWebSocketService>(TYPES.AgentEventsWebSocketService).close();
    this.get<WorkspaceWatchWebSocketService>(TYPES.WorkspaceWatchWebSocketService).close();
    // gateway.stop() awaits in-flight handler ack/nak/DLQ BEFORE drainAll closes NATS.
    await this.get<NatsAgentMessagingGateway>(TYPES.AgentMessagingGateway).stop();
    await this.get<NatsConnectionProvider>(TYPES.NatsConnectionProvider).drainAll();
    await this.get<DockerPtyService>(TYPES.PtyService).shutdown();
    await this.get<Database>(TYPES.DatabaseConnection).close();
  }

  // Container stats for health checks
  getContainerStats() {
    return {
      servicesCount: this.services.size,
      initialized: this.initialized,
      services: Array.from(this.services.keys()).map((s) => s.description ?? String(s))
    };
  }
}