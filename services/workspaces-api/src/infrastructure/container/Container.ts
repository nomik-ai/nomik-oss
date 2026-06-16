// 🟡 INFRASTRUCTURE LAYER — Workspace Service Dependency Injection Container
//
// SERVICE-ARCHITECTURE-CANONICAL §3 — object-graph wiring extracted VERBATIM
// from server.ts setupRoutes(). The construction/side-effect order is
// load-bearing (EventsBusPool → connectors → reviver, late-bound
// eventsBusPool/costConsumer closures, scheduler/seeder .start()s, NATS
// pool fan-in subscribers). FAITHFULNESS > elegance — the entire sequence is
// preserved in initialize() in its original order; server.ts now only resolves
// the built routers + mounts them.

import { Database, PostgresSuppressionList, RedisIdempotencyStore, setSuppressionCheck, setIdempotencyStore, createAuthMiddleware, closeAllRedisClients, closeIdempotencyStore, wireEntitlementProvider, type Logger } from '@nomik/platform';
import appConfig from '@config/environment';
import { WorkflowRunStreamWebSocketService } from '@infrastructure/websocket/WorkflowRunStreamWebSocketService';

// SERVICE-ARCHITECTURE-CANONICAL §4 — static ESM imports for the modules
// constructed inside initialize(). Construction/wiring/ordering all stay here;
// server.ts holds only the symbol resolution + mounting.
import { createWorkspaceRoutes } from '@presentation/routes/workspaceRoutes';
import { WorkspaceController } from '@presentation/controllers/WorkspaceController';
import { CreateWorkspaceUseCase } from '@application/usecases/CreateWorkspaceUseCase';
import { EnsurePersonalWorkspaceUseCase } from '@application/usecases/EnsurePersonalWorkspaceUseCase';
import { PostgresWorkspaceRepository } from '@infrastructure/repositories/PostgresWorkspaceRepository';
import { AuditLogService, AuditController, createAuditRoutes } from '@modules/audit';
import { NatsAccountPusher } from '@infrastructure/nats/NatsAccountPusher';
import { OracleSeeder } from '@application/services/OracleSeeder';
import { SkillSeeder } from '@application/services/SkillSeeder';
import { MemberArrivalNotifier } from '@application/services/MemberArrivalNotifier';
import { WorkspaceGeneralChannel } from '@infrastructure/nats/WorkspaceGeneralChannel';
import { OracleAutoStart } from '@infrastructure/http/OracleAutoStart';
import { PostgresWorkflowRepository, BuiltInWorkflowInstaller, WorkflowsModule, createWorkflowRoutes, WorkflowScheduler, WorkflowHookController, createWorkflowHookRoutes } from '@modules/workflows';
import { StuckAgentReconciler } from '@application/services/StuckAgentReconciler';
import { WorkspaceTeardownSweeper } from '@application/services/WorkspaceTeardownSweeper';
import { PostgresVaultRepository } from '@infrastructure/repositories/PostgresVaultRepository';
import { VaultController } from '@presentation/controllers/VaultController';
import { PostgresMembershipRepository } from '@infrastructure/repositories/PostgresMembershipRepository';
import { PostgresActivationFunnelRepository } from '@infrastructure/repositories/PostgresActivationFunnelRepository';
import { MembershipController } from '@presentation/controllers/MembershipController';
import { PostgresInvitationRepository } from '@infrastructure/repositories/PostgresInvitationRepository';
import { InviteController } from '@presentation/controllers/InviteController';
import { createInviteRoutes } from '@presentation/routes/inviteRoutes';
import { MemberContextController } from '@presentation/controllers/MemberContextController';
import { PostgresMemberContextModelRepository } from '@infrastructure/repositories/PostgresMemberContextModelRepository';
import { MemberContextEngineController } from '@presentation/controllers/MemberContextEngineController';
import { PostgresGdprRepository } from '@infrastructure/repositories/PostgresGdprRepository';
import { GdprController } from '@presentation/controllers/GdprController';
import { NatsWorkspaceEraser } from '@infrastructure/erase/NatsWorkspaceEraser';
import { WorkspaceFilesEraser } from '@infrastructure/erase/WorkspaceFilesEraser';
import { WorkspaceNetworkEraser } from '@infrastructure/erase/WorkspaceNetworkEraser';
import { RuntimeWorkspaceEraser } from '@infrastructure/erase/RuntimeWorkspaceEraser';
import { RuntimeCapHardClient } from '@infrastructure/http/RuntimeCapHardClient';
import { PostgresKillswitchRepository } from '@infrastructure/repositories/PostgresKillswitchRepository';
import { KillswitchController } from '@presentation/controllers/KillswitchController';
import { createKillswitchRoutes } from '@presentation/routes/killswitchRoutes';
import { PostgresAutonomyRepository } from '@infrastructure/repositories/PostgresAutonomyRepository';
import { AutonomyController } from '@presentation/controllers/AutonomyController';
import { createAutonomyRoutes } from '@presentation/routes/autonomyRoutes';
import { CostModule, CostConsumer, CostStreamHub, createCostRoutes, CostController, ModelsController, ToolEventModule, LlmCallEventModule } from '@modules/cost';
import { PostgresTraceRepository, TraceController, createTraceRoutes } from '@modules/trace';
import { BoardTaskProjector } from '@modules/board/infrastructure/BoardTaskProjector';
import { WebModule, createWebRoutes } from '@modules/web';
import { createAgentRuntimeRoutes } from '@presentation/routes/agentRuntimeRoutes';
import { createAnalyticsIngestRoutes } from '@presentation/routes/analyticsIngestRoutes';
import { IngestTurnDetailUseCase } from '@application/usecases/IngestTurnDetailUseCase';
import { createTeamRoutes } from '@presentation/routes/teamRoutes';
import { TeamController } from '@presentation/controllers/TeamController';
import { CreateTeamUseCase } from '@application/usecases/CreateTeamUseCase';
import { PostgresTeamRepository } from '@infrastructure/repositories/PostgresTeamRepository';
import { PostgresBillingRepository } from '@infrastructure/repositories/PostgresBillingRepository';
import { PostgresOrgBillingRepository } from '@infrastructure/repositories/PostgresOrgBillingRepository';
import { EntitlementService } from '@application/services/EntitlementService';
import { PlansController } from '@presentation/controllers/PlansController';
import { SubscriptionController } from '@presentation/controllers/SubscriptionController';
import { CheckoutController } from '@presentation/controllers/CheckoutController';
import { OrgBillingController } from '@presentation/controllers/OrgBillingController';
import { StripeWebhookController } from '@presentation/controllers/StripeWebhookController';
import { createBillingRoutes, createStripeWebhookRoutes } from '@presentation/routes/billingRoutes';
import { StripeClient } from '@infrastructure/billing/StripeClient';
import { UsageReader } from '@infrastructure/billing/UsageReader';
import { Ws3CapClient } from '@infrastructure/billing/Ws3CapClient';
import { NotificationsModule, NotificationController, createNotificationRoutes, DigestScheduler, ReminderScheduler, NotificationGcScheduler, NotificationsNatsSubscriber, PostgresNotificationRepository, DeliveryDispatcher, NotificationActionGrantRepository, NotificationLiveHub, buildAgentNotice, type NotifyDeliverFn, type DeliverPayload, type ApprovalActionResolver } from '@modules/notifications';
import { ActionApprovalService } from '@modules/approvals/ActionApprovalService';
import { createS2sFetch } from '@nomik/platform';
import { KnowledgeModule, PostgresKnowledgeRepository, EmbeddingService } from '@modules/knowledge';
import { wireRecordsModule } from '@modules/records/presentation/routes';
import { wireContextModule } from '@modules/context/presentation/routes';
import { wireAgendaModule } from '@modules/agenda/presentation/routes';
import { wireGoalsModule } from '@modules/goals/presentation/routes';
import { wireBoardRoutes } from '@modules/board/presentation/routes';
import { wireInvoicingModule } from '@modules/invoicing/presentation/routes';
import { wireExternalAgentsModule } from '@modules/external-agents/presentation/routes';
import { wireSuiteModule } from '@modules/suite/routes';
import { CapabilitiesController, createCapabilitiesRoutes } from '@modules/oracle';
import { ConnectorsModule, createConnectorRoutes, createConnectorS2sRoutes, EventsBusPool } from '@modules/connectors';
import { StuckAgentReviver } from '@application/services/StuckAgentReviver';
import { ApprovalSweepScheduler } from '@modules/approvals/ApprovalSweepScheduler';
import { DailyContextSweepScheduler } from '@modules/context/application/DailyContextSweepScheduler';
import { PostgresOracleQuotaRepository, OracleQuotaController, createOracleQuotaRoutes } from '@modules/oracle-quota';
import { PostgresTemplateRepository, TemplatesController, createTemplateRoutes, createTemplateS2SRoutes } from '@modules/templates';
import { PostgresRecipeRepository, RecipesController, createRecipeRoutes } from '@modules/recipes';
import { createAdminS2sRoutes } from '@presentation/routes/adminS2sRoutes';

import type { Router } from 'express';

// Typed resolution keys (spec §3 — no string keys, no getService escape hatch).
// Symbol.for keeps one shared symbol per id within the process. Each entry maps
// to a built router server.ts mounts (after init), PLUS the three infra deps the
// server itself needs after init: the shared Database (WS-upgrade / getSharedDatabase
// / graceful-shutdown), the EventsBusPool (graceful-shutdown drain), and the
// WorkflowRunStream (WS-upgrade dispatcher).
export const TYPES = {
  // Infra deps server.ts resolves directly
  Db: Symbol.for('Db'),
  EventsBusPool: Symbol.for('EventsBusPool'),
  WorkflowRunStream: Symbol.for('WorkflowRunStream'),
  // Routers (mounted in setupRoutes, same order as the original 925-993 block)
  WorkspaceRoutes: Symbol.for('WorkspaceRoutes'),
  TeamRoutes: Symbol.for('TeamRoutes'),
  InviteRoutes: Symbol.for('InviteRoutes'),
  KillswitchRoutes: Symbol.for('KillswitchRoutes'),
  AutonomyRoutes: Symbol.for('AutonomyRoutes'),
  AuditRoutes: Symbol.for('AuditRoutes'),
  AgentRuntimeRoutes: Symbol.for('AgentRuntimeRoutes'),
  AnalyticsIngestRoutes: Symbol.for('AnalyticsIngestRoutes'),
  CostRoutes: Symbol.for('CostRoutes'),
  TraceRoutes: Symbol.for('TraceRoutes'),
  BillingRoutes: Symbol.for('BillingRoutes'),
  NotificationRoutes: Symbol.for('NotificationRoutes'),
  KnowledgeRoutes: Symbol.for('KnowledgeRoutes'),
  RecordsRoutes: Symbol.for('RecordsRoutes'),
  ContextRoutes: Symbol.for('ContextRoutes'),
  AgendaRoutes: Symbol.for('AgendaRoutes'),
  GoalsRoutes: Symbol.for('GoalsRoutes'),
  BoardRoutes: Symbol.for('BoardRoutes'),
  InvoicingRoutes: Symbol.for('InvoicingRoutes'),
  ExternalAgentsRoutes: Symbol.for('ExternalAgentsRoutes'),
  SuiteRoutes: Symbol.for('SuiteRoutes'),
  CapabilitiesRoutes: Symbol.for('CapabilitiesRoutes'),
  ConnectorRoutes: Symbol.for('ConnectorRoutes'),
  ConnectorS2sRoutes: Symbol.for('ConnectorS2sRoutes'),
  WebRoutes: Symbol.for('WebRoutes'),
  WorkflowRoutes: Symbol.for('WorkflowRoutes'),
  WorkflowHookRoutes: Symbol.for('WorkflowHookRoutes'),
  OracleQuotaRoutes: Symbol.for('OracleQuotaRoutes'),
  TemplateRoutes: Symbol.for('TemplateRoutes'),
  TemplateS2SRoutes: Symbol.for('TemplateS2SRoutes'),
  RecipeRoutes: Symbol.for('RecipeRoutes'),
  StripeWebhookRoutes: Symbol.for('StripeWebhookRoutes'),
  AdminS2sRoutes: Symbol.for('AdminS2sRoutes'),
  // Voice routers (env-gated — only set inside their build blocks; resolve via getOptional)
  VoiceRoomRoutes: Symbol.for('VoiceRoomRoutes'),
  VoiceProviderS2sRoutes: Symbol.for('VoiceProviderS2sRoutes'),
  VoiceNumberRoutes: Symbol.for('VoiceNumberRoutes'),
  CallRoutes: Symbol.for('CallRoutes'),
  LiveKitWebhookController: Symbol.for('LiveKitWebhookController'),
} as const;

export class DIContainer {
  private deps = new Map<symbol, unknown>();

  constructor(private readonly logger: Logger) {}

  get<T>(id: symbol): T {
    const d = this.deps.get(id);
    if (d === undefined) {
      throw new Error(`Dependency '${id.description ?? String(id)}' not found`);
    }
    return d as T;
  }

  getOptional<T>(id: symbol): T | undefined {
    return this.deps.get(id) as T | undefined;
  }

  async initialize(): Promise<void> {
    // Import and mount actual workspace routes
    // Scoped child of the bootLogger — same service tag + JSON shape + ALS
    // context merge as everything else in workspaces-api, just with an extra
    // {component:'workspace-routes'} tag for filterability.
    const logger = this.logger.child({ component: 'workspace-routes' });

    const dbConfig = {
      host: process.env.POSTGRES_HOST || 'localhost',
      port: parseInt(process.env.POSTGRES_PORT || '15432'),
      database: process.env.POSTGRES_DB || 'agentworkspace_auth',
      username: process.env.POSTGRES_USER || 'agentworkspace',
      password: process.env.POSTGRES_PASSWORD || 'postgres',
      // D50: primary (request-path) pool — assert least-privilege so FORCE RLS engages.
      assertLeastPrivilege: true,
    };

    const dbConnection = new Database(dbConfig, logger);
    await dbConnection.connect();
    // Seam A — install the quota tier authority. OSS: no-op (unlimited default);
    // Cloud: billing-backed StripeEntitlementProvider from ee/entitlements.
    await wireEntitlementProvider();
    // Hoist onto the instance so start()'s WS upgrade dispatcher can
    // share the same Database for membership checks (no second pool).
    this.deps.set(TYPES.Db, dbConnection);

    // Install the shared suppression check so this service's invite/promotion
    // emails refuse to dispatch to hard-bounced or complained addresses.
    // Reads auth.email_suppressions (populated by the Resend webhook handled
    // in accounts-api). Same DB as accounts-api, identical lookup.
    setSuppressionCheck(new PostgresSuppressionList(dbConnection));
    setIdempotencyStore(new RedisIdempotencyStore());
    logger.info('📭 Email suppression + idempotency installed (shared DB + Redis)');

    // WS11 §4 — per-workspace audit log + decisions ledger (Postgres mirror of
    // the runtime KV approvals stream). Hoisted ahead of every controller so
    // each one takes an `audit.emit(...)` reference at construction time.
    const auditLogService = new AuditLogService(dbConnection, logger);
    const auditController = new AuditController(auditLogService, logger);

    // PR4 P3 — NATS account pusher. Under `resolver: full` the broker no longer
    // pulls JWTs via HTTP; workspaces-api PUSHES them via $SYS.REQ.CLAIMS.UPDATE
    // (a) at workspace create (callback wired into the repo below) and (b) on
    // boot as a backfill pass (kicked off below after server setup). The pusher
    // is a no-op when NATS_SYS_ACCOUNT_SEED is unset — the workspace still
    // commits, the broker just won't admit clients for it until the env is wired.
    const natsAccountPusher = new NatsAccountPusher(
      dbConnection,
      process.env.NATS_URL || 'nats://localhost:4222',
      { systemAccountSeed: process.env.NATS_SYS_ACCOUNT_SEED }
    );

    // Repo no longer owns the post-commit broker push (the use case does, post-
    // TX), so its constructor stays clean (db + logger only). Keeps a broker
    // outage from being able to unwind the workspace row.
    const workspaceRepository = new PostgresWorkspaceRepository(dbConnection, logger);

    // PR4 P3 — fire-and-forget backfill of every existing workspace account
    // JWT into the broker on boot. Idempotent (broker no-ops if the JWT is
    // unchanged), so re-running on every restart is safe. The pusher already
    // skips quietly when NATS_SYS_ACCOUNT_SEED is unset.
    void natsAccountPusher.backfillFromDatabase()
      .then((result: { pushed: number; skipped: number; errors: string[] }) => {
        if (result.skipped === -1) {
          logger.warn('NATS account backfill skipped — NATS_SYS_ACCOUNT_SEED unset');
        } else if (result.errors.length > 0) {
          logger.warn('NATS account backfill completed with errors', {
            pushed: result.pushed,
            errorCount: result.errors.length,
            firstErrors: result.errors.slice(0, 3),
          });
        } else if (result.pushed > 0) {
          logger.info('NATS account backfill complete', { pushed: result.pushed });
        }
      })
      .catch((err: any) => {
        logger.error('NATS account backfill failed', { error: err?.message || String(err) });
      });

    // "Works all the time" robustness: the operator-mode resolver holds account
    // JWTs in NATS's /data/jwt, which is NOT persisted across a NATS container
    // recreate on Coolify hosts (Coolify strips bind-mounts from
    // custom_docker_run_options, so /data can't be host-mounted). Without this,
    // a NATS restart/crash strands every agent until workspaces-api reboots. A
    // periodic re-push re-seeds the resolver within one interval of any NATS
    // restart. Idempotent (broker no-ops on unchanged JWTs); cheap (one SYS
    // connection, N small requests). Disable with NATS_BACKFILL_INTERVAL_MS=0.
    const backfillIntervalMs = Number(process.env.NATS_BACKFILL_INTERVAL_MS) || 120_000;
    if (backfillIntervalMs > 0) {
      const backfillTimer = setInterval(() => {
        void natsAccountPusher.backfillFromDatabase().catch((err: any) =>
          logger.warn('NATS periodic backfill failed', { error: err?.message || String(err) }));
      }, backfillIntervalMs);
      backfillTimer.unref();
    }
    // WS7 D3 — Oracle auto-create at workspace-create (paired with agents-api
    // 007 backfill for existing rows). One per workspace, always-on.
    // Slack-faithful #general — bootstrap a default workspace-wide channel
    // alongside the Oracle; owner + Nomik are the initial members and every
    // membership add/remove keeps the list in sync.
    // OracleAutoStart — best-effort, fires `/v1/agents/:id/start` in the
    // background so the Oracle actually appears 'online' in the chat (without
    // it the agent is registered but has no sandbox session).
    const oracleSeeder = new OracleSeeder(dbConnection, logger);
    // Every new workspace is seeded with the baseline skill catalog (@nomik/skills) on create —
    // WITH embeddings so the semantic skill_hint can rank them for selection from the first turn
    // (else they'd be FTS-only and selection regresses to token overlap). The embed pair is
    // best-effort inside the seeder; an unreachable embedder just leaves skills FTS-searchable.
    // The deps are stateless wrappers over the shared Database (same pattern as
    // provisionerWorkflowRepo below); the vault reader embeds skills in the SAME space the query
    // uses (hosted 1536 vs local 768) — else semantic selection goes dark in any workspace with a
    // hosted embedding key.
    const skillSeeder = new SkillSeeder(
      dbConnection,
      logger,
      new EmbeddingService(logger),
      new PostgresKnowledgeRepository(dbConnection, logger),
      new PostgresVaultRepository(dbConnection, logger),
    );
    const generalChannel = new WorkspaceGeneralChannel(dbConnection, logger, appConfig.nats.url);
    const oracleAutoStart = new OracleAutoStart(logger);
    // ORACLE-UNIFICATION — the runtime-api Nomik branch reads NOMIK_ORACLE_ANTHROPIC_KEY
    // (platform-level subsidy key, NOT vault) when minting the Oracle container's
    // env. Unset = container boots, every Anthropic call 401s, Nomik looks
    // online in the roster but produces no output. Warn loud at boot so the
    // operator sees the gap immediately instead of from a confused user report.
    if (!process.env.NOMIK_ORACLE_ANTHROPIC_KEY) {
      logger.warn('⚠️  NOMIK_ORACLE_ANTHROPIC_KEY unset — Nomik containers will boot but every inference call will 401. Set this on runtime-api (and here for parity) before launch.');
    }
    // WS-WORKFLOWS Phase 5 — workspace provisioner. Built early so the
    // CreateWorkspaceUseCase can install built-in workflows post-commit
    // (D-WF-3 feature-pipeline + 4 connector-bundled templates). The
    // installer holds its own PostgresWorkflowRepository — a separate
    // instance from the one in WorkflowsModule (both are stateless wrappers
    // over the shared Database; constructing twice is intentional, not a
    // smell — avoids reordering the module init graph just for one DI
    // edge). NOMIK_WORKFLOW_AUTOINSTALL=0 disables for tests / restore
    // paths that need to bootstrap workspaces without templates.
    const provisionerWorkflowRepo = new PostgresWorkflowRepository(dbConnection);
    const workflowInstaller = process.env.NOMIK_WORKFLOW_AUTOINSTALL === '0'
      ? undefined
      : new BuiltInWorkflowInstaller(provisionerWorkflowRepo, logger);

    // Phase E C5 + C6 — late-bound EventsBusPool ref. The pool is built
    // further down in initialize() (after the connectors module require()),
    // but two callers up here (CreateWorkspaceUseCase + NatsWorkspaceEraser)
    // need to invoke it. Wrapper closures capture the live ref + route
    // calls to the eventual pool. Until the pool is assigned, both calls
    // no-op cleanly (workspace still created; eraser still drops streams
    // via its own account-authed conn).
    let lateBoundEventsBusPool: {
      attachWorkspaceById(workspaceId: string): Promise<unknown>;
      detachWorkspace(workspaceId: string): Promise<void>;
      getBus(workspaceId: string): Promise<{
        // Method shorthand (not arrow-property) on purpose — method signatures are bivariant,
        // so the REAL EventsBus (nats' stricter PublishOptions) stays assignable (the
        // ApprovalNotifier BusPoolLike precedent).
        nc: { publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }): void; isClosed?: () => boolean };
        js: { publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }): Promise<unknown> };
      } | null>;
    } | null = null;
    const eventsBusPoolForCreate = {
      attachWorkspaceById: async (wsId: string): Promise<unknown> =>
        lateBoundEventsBusPool?.attachWorkspaceById(wsId) ?? null,
    };
    const eventsBusPoolForErase = {
      detachWorkspace: async (wsId: string): Promise<void> => {
        await lateBoundEventsBusPool?.detachWorkspace(wsId);
      },
    };

    // Same late-bound closure pattern for CostConsumer — it's built ~150 lines
    // below (after the connectors module require), but CreateWorkspaceUseCase
    // up here needs the hot-add hook. Without this, a workspace created post-
    // boot has no consumer for its cost.recorded.<wsId> messages and its cost
    // ledger silently stays empty until the next workspaces-api restart.
    let lateBoundCostConsumer: {
      attachWorkspaceById(workspaceId: string): Promise<unknown>;
    } | null = null;
    const costConsumerForCreate = {
      attachWorkspaceById: async (wsId: string): Promise<unknown> =>
        lateBoundCostConsumer?.attachWorkspaceById(wsId) ?? null,
    };

    // Same late-bound pattern for the board projector (P3) — hot-add a new workspace's board.task
    // .updated subscription post-commit so its board_task read-model populates without a restart.
    let lateBoundBoardProjector: { attachWorkspaceById(workspaceId: string): Promise<unknown> } | null = null;
    const boardProjectorForCreate = {
      attachWorkspaceById: async (wsId: string): Promise<unknown> =>
        lateBoundBoardProjector?.attachWorkspaceById(wsId) ?? null,
    };

    // gaps/12 A0 — the member-arrival spine. Rides the same late-bound pool closure (the
    // pool is built later in this method); getBus resolves null until then = fail-soft,
    // no greeting, the join/create proceeds. One notifier serves both doors.
    const arrivalNotifier = new MemberArrivalNotifier(
      { getBus: async (wsId: string) => (await lateBoundEventsBusPool?.getBus(wsId)) ?? null },
      dbConnection,
      logger,
    );

    const createWorkspaceUseCase = new CreateWorkspaceUseCase(
      workspaceRepository,
      logger,
      oracleSeeder,
      dbConnection,
      generalChannel,
      oracleAutoStart,
      // Only wire the broker push when the system-account seed is configured
      // (matches the pre-refactor gate). Without it the row commits + the
      // boot-time backfill reconciles whenever the seed lands.
      process.env.NATS_SYS_ACCOUNT_SEED ? natsAccountPusher : undefined,
      workflowInstaller,
      eventsBusPoolForCreate,
      costConsumerForCreate,
      skillSeeder,
      boardProjectorForCreate,
      arrivalNotifier,
      // P1-31 — tell runtime-api to subscribe the new workspace's cap.hard subject post-commit so
      // the WS3 hard cost cap is enforced without waiting for a runtime-api restart. s2s call.
      new RuntimeCapHardClient(logger),
    );
    // next-UX P1 (spaces) — the personal-ensure use case reuses createWorkspaceUseCase's
    // full bootstrap arc for the create branch, so a private space is never a second
    // (driftable) bootstrap path.
    const ensurePersonalWorkspaceUseCase = new EnsurePersonalWorkspaceUseCase(
      workspaceRepository,
      createWorkspaceUseCase,
      logger,
    );
    // eventsBusPoolForErase exposes detachWorkspace via the same late-bound
    // pool ref — reused here so soft-archive (DELETE /v1/workspaces/:id) drops
    // the events-bus connection instead of letting the pool reconnect-loop
    // against the torn-down account (INCIDENT-2026-06-02).
    const workspaceController = new WorkspaceController(createWorkspaceUseCase, ensurePersonalWorkspaceUseCase, workspaceRepository, logger, eventsBusPoolForErase, auditLogService);

    // PR3.3 — stuck-agent reconciler (renamed from WardenReconciler; was
    // Oracle-only, now role-agnostic so fleet agents in BLOCKED_FLEET_DORMANT
    // also get retried). Boot-time scan + periodic sweep; the PR3.2
    // StuckAgentReviver below adds the event-driven fast path so a fresh
    // connector activation brings stuck agents online within ms instead of
    // waiting up to 5 min for the next sweep. Disabled when
    // NOMIK_ORACLE_RECONCILE=0 (env name preserved for back-compat with
    // existing deploy scripts).
    let stuckAgentReconciler: import('@application/services/StuckAgentReconciler').StuckAgentReconciler | null = null;
    if (process.env.NOMIK_ORACLE_RECONCILE !== '0') {
      stuckAgentReconciler = new StuckAgentReconciler(logger, {
        intervalMs: parseInt(process.env.NOMIK_ORACLE_RECONCILE_INTERVAL_MS || '300000', 10),
      });
      stuckAgentReconciler!.start();
      logger.info('🛡  Stuck-agent reconciler started (boot scan + periodic sweep + event-driven hook)');
    }
    // Save for PR3.2 wiring — needs to be referenced after the
    // connectorsModule construction below so the EventsBusPool is available.
    const stuckAgentReconcilerRef = stuckAgentReconciler;

    // Workspace teardown sweeper — reconciles `workspace.workspaces` against
    // 4 runtime planes (tenant nets, sandbox containers, NATS account JWTs,
    // JetStream account dirs). Same gating envelope as the stuck-agent
    // reconciler so a single env flip can disable the lot. Each sub-sweep
    // is independent and silently no-ops when its prerequisite (dockerode,
    // NATS seeds, SUPERUSER_DATABASE_URL) is missing.
    if (process.env.NOMIK_TEARDOWN_SWEEP !== '0') {
      try {
        const teardownSweeper = new WorkspaceTeardownSweeper(logger, {
          intervalMs: parseInt(process.env.NOMIK_TEARDOWN_SWEEP_INTERVAL_MS || '300000', 10),
          natsServers: appConfig.nats.url,
          operatorSeed: process.env.NATS_OPERATOR_SEED,
          systemAccountSeed: process.env.NATS_SYS_ACCOUNT_SEED,
          natsContainerName: process.env.NATS_CONTAINER_NAME || 'agent-v2-nats',
        });
        teardownSweeper.start();
        logger.info('🧹 Workspace teardown sweeper started (boot scan + periodic sweep)');
      } catch (err) {
        logger.warn('teardown sweeper failed to start', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // WS-ISO PR5 — per-workspace encrypted credential vault wired alongside.
    const vaultRepository = new PostgresVaultRepository(dbConnection, logger);
    const vaultController = new VaultController(vaultRepository, logger, auditLogService);

    // WS-ISO membership API (D7 multi-owner + D4 human-only floor on the last owner).
    // NEXT-3 Surface 4: also wires the invitation_tokens repo + InviteController
    // so addMember can pivot to the email-token flow when the invitee has no
    // account yet (instead of returning 404). Public lookup + authenticated
    // accept routes are mounted at /v1/invites/:token[/accept] below.
    const membershipRepository = new PostgresMembershipRepository(dbConnection, logger);
    const invitationRepository = new PostgresInvitationRepository(dbConnection, logger);
    const membershipController = new MembershipController(membershipRepository, logger, auditLogService, dbConnection, invitationRepository, generalChannel);
    const inviteController = new InviteController(dbConnection, invitationRepository, membershipRepository, logger, auditLogService, generalChannel, arrivalNotifier);
    // inviteRoutes created below alongside the other route builders that need authMiddleware.

    // D45 — per-workspace member context prefs (self-scope). Reuses the same
    // membership repo (one table = one repo). gaps/12 A2: the wizard-handoff
    // route publishes through the arrival notifier (context update, not a
    // greeting) and the funnel route reads the five activation signals live.
    const activationFunnelRepository = new PostgresActivationFunnelRepository(dbConnection);
    const memberContextController = new MemberContextController(membershipRepository, arrivalNotifier, activationFunnelRepository, logger);

    // WS7 §2.6 (D44/D46/D47) — the Oracle's member-context tool surface: a
    // 4-endpoint engine driving the assembled view + model-of-you + starter
    // + opt-in nudge. Backed by workspace.member_context_model (migration 015),
    // versioned + glass-box (every Oracle inference carries a `reason`).
    const memberContextModelRepo = new PostgresMemberContextModelRepository(dbConnection);
    const memberContextEngineController = new MemberContextEngineController(membershipRepository, memberContextModelRepo, logger);

    // WS-ISO PR6a — GDPR export + erase (owner-gated, RLS-scoped).
    // Bullet #5 closed: erase across all 3 planes — PG (this repo), NATS
    // (account-scoped streams via PR4 P3 creds), Files (per-workspace tree).
    // PR4 P3 phase 2 — operator + system-account seeds enable the eraser's
    // pass-2 (account JWT delete via $SYS.REQ.CLAIMS.DELETE). Without them the
    // eraser still drops streams inside the account, but the residual account
    // JWT stays in the resolver until the next manual sweep.
    const natsEraser = new NatsWorkspaceEraser(
      dbConnection,
      process.env.NATS_URL || 'nats://localhost:4222',
      {
        operatorSeed: process.env.NATS_OPERATOR_SEED,
        systemAccountSeed: process.env.NATS_SYS_ACCOUNT_SEED,
        // Phase E C6 — late-bound detach hook. The pool is built later
        // in initialize(); the wrapper captures the eventual ref.
        eventsBusPool: eventsBusPoolForErase,
      }
    );
    const filesEraser = new WorkspaceFilesEraser();
    // TENANT-NETWORK-ISOLATION D-TNI-10 — fourth GDPR plane. Idempotent (skips when the tenant
    // bridge doesn't exist, e.g. flag off OR workspace never spawned an agent). Talks to the
    // local Docker socket; on the worker host this is fine. Wired even when the flag is off so
    // any orphan tenant nets from a previous flag-on window get reaped on workspace delete.
    const networkEraser = new WorkspaceNetworkEraser();
    // P1-20 — runtime plane: terminate the workspace's running agent sandbox containers (in
    // runtime-api's Docker) BEFORE dropping its data planes. s2s call, signed with the
    // workspaces-api service token; reads the runtime-api peer URL from config.
    const runtimeEraser = new RuntimeWorkspaceEraser(logger);
    const gdprRepository = new PostgresGdprRepository(dbConnection, logger, natsEraser, filesEraser, networkEraser, runtimeEraser);
    const gdprController = new GdprController(gdprRepository, logger, auditLogService);

    // WS-ISO G23 b-half — workspace kill-switch. Enforcement is per-route via
    // requireWorkspaceActive(db): agents-api wires it at the router root for /v1/agents,
    // runtime-api at the root for /v1/sessions, and workspaces-api on the two routes that
    // fan out to agent activity (POST /v1/digests/run, POST /v1/workspaces/:id/knowledge
    // /promotions/:pid/:decision). Operator-control routes here (vault writes/revokes,
    // member ops, autonomy dial, billing) intentionally remain available during a pause
    // so the operator can respond to the incident that prompted the killswitch. State
    // lives here; readers in any service use the same @nomik/platform middleware.
    const killswitchRepository = new PostgresKillswitchRepository(dbConnection, logger);
    const killswitchController = new KillswitchController(killswitchRepository, logger, auditLogService);

    // D4 + D14 — per-workspace autonomy dial. Replaces the localStorage stub in
    // apps/console-web/src/features/autonomy/api/autonomyClient.ts with a real
    // backend (one row per workspace, owner-write/member-read). Standalone router
    // (killswitch pattern) to avoid the workspaceRoutes signature churn.
    const autonomyRepository = new PostgresAutonomyRepository(dbConnection, logger);
    const autonomyController = new AutonomyController(autonomyRepository, logger, auditLogService);

    // WS3 — cost ledger + caps. CostModule funnels CostRecordedSchema events
    // (zod-parsed at the trust boundary) into the workspace.cost_event ledger
    // under RLS, then evaluates per-workspace caps + emits cost.cap.{soft,hard}
    // envelopes. CostConsumer runs one NATS connection per workspace and
    // dispatches incoming cost.recorded.<wsId> messages to the module. The
    // GET /api/usage rollup endpoint is mounted via costRoutes below.
    const costModule = new CostModule(dbConnection, logger);
    // next-UX P3 (frame f16) — the in-process live fan-out: CostConsumer publishes each
    // fresh turn + cap evaluation; GET /api/usage/stream subscribers receive it as SSE.
    const costStreamHub = new CostStreamHub();
    const costController = new CostController(costModule.repo, costModule.caps, costStreamHub, logger);
    // ModelsController reuses the already-instantiated vaultRepository (above)
    // — POST /api/models/local writes OPENAI_BASE_URL (+ optional key) through
    // the same encrypted vault path used by every other provider credential.
    const modelsController = new ModelsController(vaultRepository, logger);
    const costRoutes = createCostRoutes(costController, modelsController, createAuthMiddleware({ requireActive: true }), dbConnection);

    // INTERACTION-TRACE Phase 2 — the human↔agent debug surface. Read-only assembly over the
    // same durable ledger the cost module owns (cost_event ⋈ tool_event ⋈ llm_call_event), so
    // it reuses the shared Database; no new store, no consumer. GET /v1/api/trace/*.
    const traceController = new TraceController(new PostgresTraceRepository(dbConnection, logger), logger);
    const traceRoutes = createTraceRoutes(traceController, createAuthMiddleware({ requireActive: true }), dbConnection);

    // Web tools (AGNOSTIC-WEB-TOOLS-SPEC.md) — agnostic web_search/web_fetch backed by self-hosted
    // SearXNG + in-process Node extraction. No DB tables, no migration. Provider keys/URL live here,
    // never in the sandbox. The agent worker calls these with its AGENT_API_TOKEN.
    const webModule = new WebModule(dbConnection, logger, { searxngUrl: appConfig.search.searxngUrl });
    const webRoutes = createWebRoutes(webModule.controller, createAuthMiddleware({ requireActive: true }), dbConnection);
    // The consumer needs the workspace operator seed to mint per-workspace user
    // creds (same path NatsWorkspaceEraser uses). Without NATS_OPERATOR_SEED the
    // consumer doesn't start — cost emit still works at the worker side, the
    // ledger just doesn't fill until the seed is configured (visible degradation,
    // not a silent void).
    const costConsumer = process.env.NATS_OPERATOR_SEED
      ? new CostConsumer(
          dbConnection,
          process.env.NATS_URL || 'nats://localhost:4222',
          process.env.NATS_OPERATOR_SEED,
          costModule,
          logger,
          costStreamHub
        )
      : null;
    if (costConsumer) {
      // Wire the late-bound ref so CreateWorkspaceUseCase's hot-add closure
      // routes to the real consumer. Synchronous assignment — by the time any
      // workspace is created via the HTTP surface, start() will have at least
      // begun (fire-and-forget below) and attachWorkspaceById's running guard
      // handles the in-flight start gracefully.
      lateBoundCostConsumer = costConsumer;
      // Fire-and-forget at boot — start() enumerates workspaces and attaches
      // per-workspace subscribers. Failures per workspace are logged but don't
      // block server startup.
      void costConsumer.start().catch((e: any) => {
        logger.error('cost consumer failed to start', { error: e?.message || String(e) });
      });
    } else {
      logger.warn('cost consumer NOT started — NATS_OPERATOR_SEED unset');
    }

    // P3 board projector — same NATS_OPERATOR_SEED gate + late-bound + fire-and-forget start as
    // CostConsumer. Projects t.<ws>.agents.board.task.updated → workspace.board_task read-model.
    const boardProjector = process.env.NATS_OPERATOR_SEED
      ? new BoardTaskProjector(
          dbConnection,
          process.env.NATS_URL || 'nats://localhost:4222',
          process.env.NATS_OPERATOR_SEED,
          logger,
        )
      : null;
    if (boardProjector) {
      lateBoundBoardProjector = boardProjector;
      void boardProjector.start().catch((e: any) => {
        logger.error('board projector failed to start', { error: e?.message || String(e) });
      });
    } else {
      logger.warn('board projector NOT started — NATS_OPERATOR_SEED unset');
    }

    // signature-only verify + reject inactive users (the prior workspace middleware behavior)
    const authMiddleware = createAuthMiddleware({ requireActive: true });
    const workspaceRoutes = createWorkspaceRoutes(workspaceController, vaultController, membershipController, gdprController, memberContextController, memberContextEngineController, authMiddleware, dbConnection);
    const killswitchRoutes = createKillswitchRoutes(killswitchController, authMiddleware, dbConnection);
    const autonomyRoutes = createAutonomyRoutes(autonomyController, authMiddleware, dbConnection);
    const auditRoutes = createAuditRoutes(auditController, authMiddleware, dbConnection);
    // D-PERS-1..3 (GET persona) + D-PERS-4/6/7 (PATCH persona w/ NATS hot-reload emit). Standalone
    // router so the parallel session iterating workspaceRoutes/agent surfaces doesn't collide.
    // Uses the same lateBoundEventsBusPool closure pattern as CreateWorkspaceUseCase — eventsBusPool
    // is built later in this method (~line 543); the closure resolves to null until then (safe).
    const agentRuntimeBusPool = {
      getBus: async (wsId: string) => (await lateBoundEventsBusPool?.getBus(wsId)) ?? null,
    };
    const agentRuntimeRoutes = createAgentRuntimeRoutes(authMiddleware, dbConnection, agentRuntimeBusPool);

    // TOOL-ECONOMICS Phase 1 — analytics turn-detail ingest (HTTP, NOT NATS — per
    // docs/specs/TOOL-ECONOMICS.md §0.8). Worker batches tool_event + llm_call_event per
    // turn and POSTs to /v1/workspaces/:id/agents/:agentId/analytics/turn-detail. Cost
    // emission stays on the existing NATS cost.recorded path. The repos + use case are
    // constructed once and injected; the route handler is fire-and-forget from the
    // worker's POV (the worker uses fetch(...).catch()).
    const toolEventModule = new ToolEventModule(dbConnection, logger);
    const llmCallEventModule = new LlmCallEventModule(dbConnection, logger);
    const ingestTurnDetail = new IngestTurnDetailUseCase(dbConnection, toolEventModule, llmCallEventModule, logger);
    const analyticsIngestRoutes = createAnalyticsIngestRoutes(authMiddleware, dbConnection, ingestTurnDetail);

    // Teams (control-plane feature, same service + DB)
    const teamRepository = new PostgresTeamRepository(dbConnection, logger);
    const createTeamUseCase = new CreateTeamUseCase(teamRepository, logger);
    const teamController = new TeamController(createTeamUseCase, teamRepository, logger);
    const teamRoutes = createTeamRoutes(teamController, authMiddleware, dbConnection);
    const inviteRoutes = createInviteRoutes(inviteController, authMiddleware, dbConnection);

    // PR4 P3 phase 2 — NATS URL-resolver endpoint. RETIRED 2026-05-24: broker
    // now uses `resolver: { type: full }` and account JWTs are PUSHED via
    // $SYS.REQ.CLAIMS.UPDATE (see NatsAccountPusher above). The URL resolver
    // path was deprecated by NATS 2026 and incompatible with the SYS-account
    // resolver_preload required for operator-mode boot. The route file was
    // removed in W2 (service-convergence) — it was unmounted and RLS-incompatible.

    // WS9 — billing module (Stripe subscriptions + entitlements + usage display + webhook).
    // D2 LOCKED: seats + BYO-key, no inference metering. Module-first inside workspaces-api
    // (the workspace IS the billing tenant). Cleanup C4 split the controller into 4:
    // PlansController (catalog), SubscriptionController (read/entitlements/usage),
    // CheckoutController (checkout/portal), StripeWebhookController (webhook).
    // Dev-safe: STRIPE_SECRET_KEY / WS3_API_URL unset → routes 503 / return zeros
    // rather than erroring at boot.
    const billingRepository = new PostgresBillingRepository(dbConnection, logger);
    // C3 — boot-time env→price-id sync. If STRIPE_PRICE_PRO / STRIPE_PRICE_BUSINESS /
    // STRIPE_PRICE_ENTERPRISE are set, UPDATE billing.plan (idempotent). Dev (unset) → plan.stripe_price_id
    // stays NULL → Upgrade button disabled. Prod = set the envs, restart, prices wire automatically.
    await billingRepository.syncStripePriceIdsFromEnv();
    // org-as-billing-parent: the org-plan FLOOR for the MAX-inheritance resolution (mig 224).
    const orgBillingRepository = new PostgresOrgBillingRepository(dbConnection, logger);
    const entitlementService = new EntitlementService(billingRepository, logger, orgBillingRepository);
    const stripeClient = new StripeClient();
    // Reads the in-process cost ledger directly (costModule.repo, built above) — NOT a separate
    // WS3 service over HTTP (which doesn't exist; the peer URL is unset). See UsageReader.
    const usageReader = new UsageReader(logger, costModule.repo);
    const ws3CapClient = new Ws3CapClient(logger);
    const plansController = new PlansController(billingRepository, logger);
    const subscriptionController = new SubscriptionController(
      billingRepository, entitlementService, usageReader, logger,
    );
    const checkoutController = new CheckoutController(
      billingRepository, stripeClient,
      {
        successUrl: process.env.STRIPE_CHECKOUT_SUCCESS_URL ?? 'http://localhost:3105/',
        cancelUrl: process.env.STRIPE_CHECKOUT_CANCEL_URL ?? 'http://localhost:3105/',
        portalReturnUrl: process.env.STRIPE_PORTAL_RETURN_URL ?? 'http://localhost:3105/',
      },
      logger,
    );
    const stripeWebhookController = new StripeWebhookController(
      dbConnection, billingRepository, orgBillingRepository, stripeClient, ws3CapClient, logger,
    );
    // org-as-billing-parent (Slice B): the org subscribe/read controller. Checkout success/cancel return
    // to the org-home; reuses the same web base as the workspace checkout.
    const orgBillingWebBase = (process.env.STRIPE_CHECKOUT_SUCCESS_URL ?? 'http://localhost:3105/').replace(/\/+$/, '');
    const orgBillingController = new OrgBillingController(
      dbConnection, billingRepository, orgBillingRepository, stripeClient, orgBillingWebBase, logger,
    );
    const billingRoutes = createBillingRoutes(
      plansController, subscriptionController, checkoutController, orgBillingController, authMiddleware, dbConnection,
    );
    const stripeWebhookRoutes = createStripeWebhookRoutes(stripeWebhookController);

    // WS8 — notifications module (in-app inbox + per-user prefs + digest run +
    // NATS subscriber). Module-first inside workspaces-api per spec §126 (the
    // workspace IS the notification tenant). The subscriber consumes the
    // contract envelopes from @nomik/platform/events on `gate.>`, `cost.cap.>`,
    // `mention.>`, `blocker.>` and hands them to the same `ingestEvent` funnel
    // the test exercises programmatically. Env-guarded: NATS_URL unset → the
    // subscriber logs disabled + the inbox + digest + HTTP routes all still
    // work (dev/CI without a broker). DigestScheduler ticks every minute.
    // NOTIFICATION-ENGINE — out-of-band delivery (push + email) is driven by the
    // DeliveryDispatcher, which calls accounts-api over s2s (it owns devices/VAPID/
    // email). Approval-class notifications also mint single-use action tokens so the
    // service worker can Approve/Deny straight from the push. Best-effort: a delivery
    // hiccup never blocks the durable in-app inbox row.
    const notifyS2sFetch = createS2sFetch({ callerService: 'workspaces-api' });
    const accountsNotifyUrl = `${appConfig.peers.accountsApiUrl}/v1/internal/_s2s/notify/deliver`;
    const notifyDeliver: NotifyDeliverFn = async (payload: DeliverPayload) => {
      try {
        const res = await notifyS2sFetch(accountsNotifyUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) { logger.debug?.('notify deliver non-2xx', { status: res.status, userId: payload.userId }); return; }
        // Observability — accounts-api returns the delivery outcome; log it (it was
        // computed then discarded before). One structured line unlocks operator
        // visibility into push reach/sends, dead-sub pruning, and email-fallback rate.
        const out = (await res.json().catch(() => null)) as { data?: { pushReachable?: number; pushSent?: number; pruned?: number; emailSent?: boolean } } | null;
        const d = out?.data;
        if (d) {
          logger.info?.('notify.delivered', {
            userId: payload.userId,
            eventType: payload.notification.eventType,
            channels: payload.notification.channels,
            pushReachable: d.pushReachable, pushSent: d.pushSent, pruned: d.pruned, emailSent: d.emailSent,
          });
        }
      } catch (err) {
        logger.debug?.('notify deliver failed (best-effort)', { error: err instanceof Error ? err.message : String(err) });
      }
    };
    const notifyActionGrants = new NotificationActionGrantRepository(dbConnection);
    const deliveryDispatcher = new DeliveryDispatcher(
      new PostgresNotificationRepository(dbConnection),
      notifyActionGrants,
      notifyDeliver,
      logger,
    );
    // Live inbox hub — ingestEvent pings open SSE connections on insert (every
    // instance's NATS subscriber ingests, so this is cross-instance for the
    // NATS-driven producers). Makes the inbox live for ALL users, not just push.
    const notificationLiveHub = new NotificationLiveHub();
    const notifications = new NotificationsModule(dbConnection, logger, deliveryDispatcher, notificationLiveHub);
    // Resolve-from-notification adapter — the SAME resolveAndMaybeExecute path the
    // operator's inline Approve uses; runs in the request's bound workspace RLS ctx.
    const notifyApprovalResolver: ApprovalActionResolver = {
      resolve: async ({ approvalId, userId, decision }) => {
        const svc = new ActionApprovalService(dbConnection, logger);
        const outcome = await svc.resolveAndMaybeExecute(approvalId, decision, userId);
        return { ok: outcome.record != null, status: outcome.record?.status };
      },
    };
    const notificationController = new NotificationController(notifications, notifyActionGrants, notifyApprovalResolver, notificationLiveHub);
    const notificationRoutes = createNotificationRoutes(notificationController, authMiddleware, dbConnection);
    const digestScheduler = new DigestScheduler(dbConnection, notifications, logger);
    digestScheduler.start();
    // NOTIFICATION-ENGINE §8 — snooze/reminder wake. Minute tick; superuser-discovers
    // only workspaces with a due-snoozed row, flips them back to unread + re-delivers.
    const reminderScheduler = new ReminderScheduler(dbConnection, notifications, logger);
    reminderScheduler.start();
    // NOTIFICATION-ENGINE §6 — hourly GC: prune expired action-token grants + old
    // read/dismissed notifications (mig 252 promised this sweeper; the index exists for it).
    const notificationGcScheduler = new NotificationGcScheduler(dbConnection, logger);
    notificationGcScheduler.start();
    // B4 Context Genesis — the standing daily context sweep (05c CM4): re-discover → diff → persist
    // born/grows/supersedes/decays + surface dormant subscriptions. Same superuser-discovery + per-(ws,ymd)
    // claim pattern as the digest scheduler; env-guarded (skips without SUPERUSER_DATABASE_URL).
    const dailyContextSweepScheduler = new DailyContextSweepScheduler(dbConnection, logger, auditLogService);
    dailyContextSweepScheduler.start();
    // AUDIT-1 (WORKFLOW-RUNNER-NATS-ISOLATION) — the subscriber runs pool-mode
    // fan-in (the notification subjects live inside each workspace account), so
    // it is started AFTER the EventsBusPool is constructed (below), not here.
    const notificationsSubscriber = new NotificationsNatsSubscriber(notifications, logger);

    // WS6 — knowledge module (workspace-scoped memory/learnings/skills/standards +
    // promotion gate). pgvector + tsvector hybrid retrieval. The vault is threaded
    // through so the dual-write EmbeddingService resolves OPENAI_API_KEY per
    // workspace (WS-ISO bullet #3: no host-env provider key reads on the
    // workspaces-api host either; same discipline as runtime-api `caca1c0`).
    // Knowledge slice — constructed ONCE (repo + embeddings + use cases +
    // controller) via the module composition class. The HTTP routes mount below;
    // the Workflow engine's in-process knowledge_query/knowledge_write steps
    // consume knowledgeModule.search/.write directly (no MCP hop). Vault threaded
    // for per-workspace OPENAI key resolution (WS-ISO #3).
    const knowledgeModule = new KnowledgeModule(dbConnection, logger, vaultRepository);
    const knowledgeRoutes = knowledgeModule.routes(authMiddleware);

    // B1 — Records plane (typed-records engine: object_type schema registry + hybrid-JSONB
    // record store, FORCE-RLS isolated, promoted generated columns + keyset query/view).
    // Migrations 196/197. Schema ops owner-gated; record CRUD member-gated.
    const recordsRoutes = wireRecordsModule(dbConnection, logger, authMiddleware, {
      autonomy: autonomyRepository,
      audit: auditLogService,
      // §7.4 live-update firehose — late-bound pool (built later this method; null until then = fail-soft no-op).
      bus: { getBus: async (wsId: string) => (await lateBoundEventsBusPool?.getBus(wsId)) ?? null },
    });

    // C0 — Context model (CONTEXT-MODEL §3, DC2). First-class Context partition + the
    // multi-valued record_contexts membership (= contexts[]) + auto-discovery from co-
    // participation communities + the Context Manager (CRUD · merge/split/archive · discover).
    // Migration 228. Owner-gated lifecycle; member-gated reads/membership; FORCE-RLS isolated.
    const contextRoutes = wireContextModule(dbConnection, logger, authMiddleware, { audit: auditLogService });

    // Agenda surface (migrations 230/231) — the unified time-plane read-model (A0) + A3 native-block
    // writes through the outbound AgendaGate. Member-gated, FORCE-RLS isolated; free-busy masking
    // server-side (§6). Provider event write-back rides the connector dispatch (A3 remainder).
    const agendaRoutes = wireAgendaModule(dbConnection, logger, authMiddleware, { autonomy: autonomyRepository, audit: auditLogService });

    // next-UX P2 (M2) — goal spine CRUD (migration 207). Member-gated, FORCE-RLS isolated.
    const goalsRoutes = wireGoalsModule(dbConnection, logger, authMiddleware);

    // next-UX P3 — board read-model read API (the queryable mirror; KV stays SoR). Member-gated.
    const boardRoutes = wireBoardRoutes(dbConnection, logger, authMiddleware);

    // INVOICING ENGINE (INVOICING-ENGINE-SPEC) — managed invoice/line_item/payment records, gapless
    // numbering, draft→finalize. Member-gated, FORCE-RLS isolated; the WRITE door for managed invoices.
    const invoicingRoutes = wireInvoicingModule(dbConnection, logger, authMiddleware, entitlementService);

    // next-UX P4 — external / BYO agent binding (migration 211). The endpoint is SSRF-validated at
    // bind-time; admin-gated writes, FORCE-RLS isolated.
    const externalAgentsRoutes = wireExternalAgentsModule(dbConnection, logger, authMiddleware);

    // next-UX P6 — the SMB suite marketplace read (GET /v1/modules/available). Runs the §5 resolver
    // (FLAG ∧ ENTITLEMENT ∧ EDITION) server-side over the EXISTING entitlement service + edition gate.
    const suiteRoutes = wireSuiteModule(entitlementService, authMiddleware, dbConnection, logger);

    // WS7 — oracle module (squads as data). Migration 014 created the table +
    // RLS; this is the CRUD surface the Oracle's MCP tool projection talks to.
    // WS7 §3 — capability registry HTTP projection. GET /v1/capabilities.
    // Stateless; no repository needed. UI + Nomik MCP + agent MCP all read
    // this single endpoint to know what's enabled.
    const capabilitiesController = new CapabilitiesController();
    const capabilitiesRoutes = createCapabilitiesRoutes(capabilitiesController, authMiddleware);

    // WS4 Phase 1 — connectors + automations module (per-workspace OAuth
    // bindings + declarative `event → condition → action` rules). HTTP
    // surface is 7 routes (catalog + binding CRUD + automation CRUD), mounted
    // at /v1 below. AutomationRunner — a NATS subscriber on `t.*.events.>`
    // that fires matching rules — starts in the background and is dev-safe
    // (logs + no-ops when NATS is unreachable; HTTP keeps working, rules
    // persist for the next start).
    // EventsBusPool opens one account-authed NATS connection per workspace
    // and ensures the CONNECTOR_EVENTS JetStream stream inside each account.
    // ConnectorsModule then wires the pool through to BOTH:
    //   - InboundWebhookController (receiver publishes via pool.getBus)
    //   - AutomationRunner (per-workspace durable JS pull on CONNECTOR_EVENTS)
    // Gated on NATS_OPERATOR_SEED (same pattern as CostConsumer); without it
    // the receiver no-ops + runner falls back to legacy single-conn core sub.
    const eventsBusPool: import('@modules/connectors').EventsBusPool | null = process.env.NATS_OPERATOR_SEED
      ? new EventsBusPool(
          dbConnection,
          process.env.NATS_URL || 'nats://localhost:4222',
          process.env.NATS_OPERATOR_SEED,
          logger,
        )
      : null;
    // Phase E C5 — bind the late-bound pool wrapper used by
    // CreateWorkspaceUseCase. Any workspace POST that lands after this line
    // gets the hot-add path; the earlier no-op is safe (start() backfills).
    lateBoundEventsBusPool = eventsBusPool;
    this.deps.set(TYPES.EventsBusPool, eventsBusPool ?? undefined);   // for graceful-shutdown drain in start()
    const connectorsModule = new ConnectorsModule(dbConnection, logger, {
      eventsBusPool: eventsBusPool ?? undefined,
      auditLogService,
      // NOTIFICATION-ENGINE — surface "connect X" when an agent hits a connector
      // that isn't connected. Same in-process funnel the WS8 subscriber uses.
      notifications,
    });
    const connectorRoutes = createConnectorRoutes(
      connectorsModule.controller,
      authMiddleware,
      dbConnection,
      connectorsModule.webhookController,
      // Phase E C9 — operator /system-health endpoint.
      connectorsModule.systemHealthController,
    );
    // Chain start: pool first (so the runner sees attached workspaces when
    // it iterates pool.entries()); module.start() always runs even on pool
    // failure so the legacy runner still tries to attach. HTTP routes are
    // already registered; this background chain doesn't block boot.
    // Phase E C10 — pass `notifications` to the broker so send.notification
    // action firings can fan out through WS8. NotificationsModule's
    // `ingestEvent` shape matches NotificationsIngester structurally; no
    // adapter needed.
    const brokerOpts = { notifications };
    if (eventsBusPool) {
      void eventsBusPool.start()
        .catch((e: any) => {
          logger.error('events-bus pool failed to start', { error: e?.message || String(e) });
        })
        .finally(() => {
          void connectorsModule.start({}, brokerOpts);
        });
      // PR3.2 — event-driven stuck-agent recovery. Subscribes per-workspace
      // to `connector.activated` (published by ConnectorsController on every
      // binding insert) and calls reconciler.reconcileWorkspace(wsId) so
      // stuck agents come online within ms instead of waiting for the
      // periodic sweep. Requires both the pool + reconciler — silently
      // disabled if either is absent (dev modes / NOMIK_ORACLE_RECONCILE=0).
      if (stuckAgentReconcilerRef) {
        const reviver = new StuckAgentReviver(eventsBusPool, stuckAgentReconcilerRef, logger);
        reviver.start();
        logger.info('🔄 StuckAgentReviver started (event-driven connector.activated → reconcile)');
      }
    } else {
      logger.warn('events-bus pool NOT started — NATS_OPERATOR_SEED unset; inbound publishes no-op + runner in legacy mode');
      void connectorsModule.start({}, brokerOpts);
    }

    // WS-WORKFLOWS — workflow primitive (6th integration primitive). Composes
    // connectors + agents + board + approvals into durable, multi-step runs.
    // See docs/specs/WS-WORKFLOWS-platform.md. The runner is dev-safe (NATS
    // unreachable → start logs + HTTP keeps serving; run dispatch returns
    // 503 cleanly).
    const workflowsModule = new WorkflowsModule(dbConnection, connectorsModule.connectorRepo, logger);
    const workflowRoutes = createWorkflowRoutes(workflowsModule.controller, authMiddleware, dbConnection);
    // Public signed webhook ingress (UNauthenticated; HMAC is the authority) —
    // POST /v1/hooks/wf/:token fires the bound workflow. Token→workspace binding
    // keeps a forged request inside its tenant (WS-WORKFLOWS P0).
    const workflowHookController = new WorkflowHookController(workflowsModule.workflowRepo, () => workflowsModule.getRunner());
    const workflowHookRoutes = createWorkflowHookRoutes(workflowHookController);
    // WORKFLOW-RUNNER-NATS-ISOLATION — the runner reuses the shared
    // per-workspace EventsBusPool (no global connection). When the pool is
    // absent (NATS_OPERATOR_SEED unset) the runner is not started; dispatch
    // rejects cleanly. The runner registers its onAttach observer before
    // enumerating entries(), so this is timing-independent of the pool's
    // own fire-and-forget start() above.
    void workflowsModule.start({
      eventsBusPool: eventsBusPool ?? undefined,
      knowledgeSearch: knowledgeModule.search,
      knowledgeWrite: knowledgeModule.write,
      // OPERATOR-NOTIFY — the `notify` step reaches the operator's inbox + push/email
      // via the notification engine IN-PROCESS (buildAgentNotice → ingestEvent), the
      // same fan-out every other operator signal uses.
      emitNotice: async (input) => {
        const { event, eventRef, payload } = buildAgentNotice(input);
        await notifications.ingestEvent(event, eventRef, payload);
      },
    });
    // GAP-1 — fire schedule-trigger workflows on their cron. In-process minute
    // tick (DigestScheduler pattern); env-guarded on SUPERUSER_DATABASE_URL +
    // a live runner, so dev/CI without a broker or superuser URL just skips.
    const workflowScheduler = new WorkflowScheduler(dbConnection, () => workflowsModule.getRunner(), logger);
    workflowScheduler.start();
    // APPROVAL-FLOW-REDESIGN Phase θ — drive the approval recovery primitives the
    // repo already had but nothing invoked: expire pending approvals past their
    // TTL + recover crash-stranded approved/carrying-out rows. Same superuser-
    // discovery substrate as the workflow scheduler (env-guarded on
    // SUPERUSER_DATABASE_URL); per-workspace work runs under full RLS.
    // Pass the EventsBusPool so the sweep can WAKE the requester when it expires
    // a pending approval or crash-recovers an approved/carrying-out one (else the
    // agent waits on a decision that will never arrive). Null → no publish.
    const approvalSweepScheduler = new ApprovalSweepScheduler(dbConnection, logger, eventsBusPool);
    approvalSweepScheduler.start();
    // AUDIT-1 — start the WS8 notifications subscriber in pool-mode fan-in now
    // that the EventsBusPool exists (constructed above). Observer-first, so it's
    // timing-independent of the pool's fire-and-forget start().
    void notificationsSubscriber.start({ eventsBusPool: eventsBusPool ?? undefined });
    // WS-WORKFLOWS Phase 3 — live run event stream. Subscribes to NATS
    // (t.<ws>.workflows.<runId>.step.* + .completed) on upgrade and
    // forwards frames to the WS client. Constructed here so the upgrade
    // dispatcher in start() can route to it.
    const workflowRunStream = new WorkflowRunStreamWebSocketService(workflowsModule, dbConnection);
    this.deps.set(TYPES.WorkflowRunStream, workflowRunStream);

    // ORACLE-UNIFICATION P1 — per-workspace Oracle token quota (migration 103). Read-only
    // public endpoint at GET /v1/workspaces/:id/oracle-quota (renamed from /warden-quota per
    // operator §10 Q7). The DB table renamed `workspace.warden_quota` → `workspace.oracle_quota`
    // in migration 182 (operator final pass — overrides the original D-ORC-11 decision). Writes
    // happen via the cost-recorded NATS subscriber on every Oracle-tagged turn (mode='managed'
    // (engine name is whatever NOMIK_ORACLE_ENGINE selected, with the platform prompt + kind
    // injected by oraclePrep), the WS9 plan-tier-sync subscriber, and the monthly reset cron.
    // The Oracle opts-augmentation lives in agent-runtime/agent-worker/src/engines/oraclePrep.ts
    // and is applied at openSession by agent-worker.ts when AGENT_KIND='oracle'.
    const oracleQuotaRepo = new PostgresOracleQuotaRepository(dbConnection);
    // P0-2 (DEEP-AUDIT §re-verify): wire the cost path to accrue Nomik-HOSTED (mode='managed') token
    // usage into oracle_quota.tokens_used on every recorded turn — the documented-but-unbuilt writer
    // (see the comment above). Without this, incrementTokens had zero callers and the free-tier hard
    // cap (tokens_used >= hard_cap) never tripped → unlimited hosted inference. CostModule increments
    // inside its recordEvent runInWorkspace, so the GUC-scoped UPDATE hits this workspace's row.
    costModule.setOracleQuota(oracleQuotaRepo);
    const oracleQuotaController = new OracleQuotaController(oracleQuotaRepo);
    const oracleQuotaRoutes = createOracleQuotaRoutes(oracleQuotaController, authMiddleware, dbConnection);

    // Templates module (migration 104) — backend-served catalog of squad +
    // single-agent templates. UI reads via GET /v1/workspaces/:id/templates;
    // Nomik reads the same endpoint via S2S so it can browse + instantiate
    // without bundling the frontend.
    //
    // System templates (workspace_id IS NULL) are seeded out-of-process via
    // `pnpm seed:templates` (uses MIGRATION_DATABASE_URL/SUPERUSER role; the
    // runtime app role is policy-blocked from inserting NULL-workspace rows
    // by design — D50). Re-run the seed after editing seed.ts.
    const templateRepo = new PostgresTemplateRepository(dbConnection);
    const templatesController = new TemplatesController(templateRepo);
    const templateRoutes = createTemplateRoutes(templatesController, authMiddleware, dbConnection);
    const templateS2SRoutes = createTemplateS2SRoutes(templateRepo, dbConnection);

    // Recipes module (migration 171) — backend-served catalog of the ~1000
    // plain-language automation recipes the topbar "Recipe" menu searches.
    // GET /v1/workspaces/:id/recipes?search=&category= returns rows + a
    // per-workspace runnability overlay (joined against active connectors).
    // System recipes (workspace_id IS NULL) are seeded out-of-process via
    // `pnpm seed:recipes` (same MIGRATION_DATABASE_URL/SUPERUSER role as
    // templates — the runtime app role is policy-blocked from NULL-workspace
    // writes by design, D50).
    const recipeRepo = new PostgresRecipeRepository(dbConnection);
    const recipesController = new RecipesController(recipeRepo);
    const recipeRoutes = createRecipeRoutes(recipesController, authMiddleware, dbConnection);

    // ── WS5 voice PR1 ──────────────────────────────────────────────────────
    // Numbers + outbound calls + the inbound LiveKit webhook. LiveKit clients
    // are constructed only when the env is configured (dev installs may not
    // have LiveKit credentials); routes still mount but 500 at call time
    // without creds, which is the correct fail-loud behavior.
    const {
      createVoiceNumberRoutes, createCallRoutes, createVoiceRoomRoutes, createVoiceProviderS2sRoutes,
      VoiceNumberController, CallController, LiveKitWebhookController, RoomController,
      createLiveKitClients, liveKitConfigFromEnv, RuntimeVoiceChannelClient,
    } = await import('@modules/voice');
    // WS5 (D-VOICE-34) — provisions a phone call's grp. channel in runtime-api before dispatch.
    const voiceChannelClient = new RuntimeVoiceChannelClient(logger);
    // WS5 G5 (D-VOICE-28) — voice-worker resolves a workspace's BYO speech keys per session.
    // Unconditional (no LiveKit creds needed): the worker calls this with its s2s token.
    const voiceProviderS2sRoutes = createVoiceProviderS2sRoutes(dbConnection);
    let voiceNumberRoutes: import('express').Router | undefined;
    let callRoutes: import('express').Router | undefined;
    let livekitWebhookController: InstanceType<typeof LiveKitWebhookController> | undefined;
    // PR2 room-join token mounts UNCONDITIONALLY: the RoomController reads the
    // LiveKit env itself and returns a 503 problem when it's unset, so an
    // unconfigured dev install answers /join cleanly (not a 404 the UI would
    // read as "endpoint not shipped yet").
    const voiceRoomRoutes = createVoiceRoomRoutes(
      new RoomController({
        url: appConfig.livekit.url, // endpoint is config; the key/secret stay .env secrets
        apiKey: process.env.LIVEKIT_API_KEY,
        apiSecret: process.env.LIVEKIT_API_SECRET,
      }),
      authMiddleware,
      dbConnection,
    );
    try {
      const lk = createLiveKitClients(liveKitConfigFromEnv());
      const voiceNumberController = new VoiceNumberController({ db: dbConnection, sipClient: lk.sip });
      const callController = new CallController({
        db: dbConnection, sipClient: lk.sip, roomService: lk.rooms, dispatch: lk.dispatch, channelClient: voiceChannelClient,
      });
      livekitWebhookController = new LiveKitWebhookController({
        db: dbConnection, dispatch: lk.dispatch, receiver: lk.receiver, channelClient: voiceChannelClient,
      });
      voiceNumberRoutes = createVoiceNumberRoutes(voiceNumberController, authMiddleware, dbConnection);
      callRoutes = createCallRoutes(callController, authMiddleware, dbConnection);
    } catch (e) {
      logger.warn('WS5 voice routes disabled — LiveKit env not configured', { error: String(e) });
    }

    // ── Bind every built router server.ts mounts (after init). Same order +
    //    same conditional gating as the original 925-993 mounting block. ──
    this.deps.set(TYPES.WorkspaceRoutes, workspaceRoutes);
    this.deps.set(TYPES.TeamRoutes, teamRoutes);
    this.deps.set(TYPES.InviteRoutes, inviteRoutes);
    this.deps.set(TYPES.KillswitchRoutes, killswitchRoutes);
    this.deps.set(TYPES.AutonomyRoutes, autonomyRoutes);
    this.deps.set(TYPES.AuditRoutes, auditRoutes);
    this.deps.set(TYPES.AgentRuntimeRoutes, agentRuntimeRoutes);
    this.deps.set(TYPES.AnalyticsIngestRoutes, analyticsIngestRoutes);
    this.deps.set(TYPES.CostRoutes, costRoutes);
    this.deps.set(TYPES.TraceRoutes, traceRoutes);
    this.deps.set(TYPES.BillingRoutes, billingRoutes);
    this.deps.set(TYPES.NotificationRoutes, notificationRoutes);
    this.deps.set(TYPES.KnowledgeRoutes, knowledgeRoutes);
    this.deps.set(TYPES.RecordsRoutes, recordsRoutes);
    this.deps.set(TYPES.ContextRoutes, contextRoutes);
    this.deps.set(TYPES.AgendaRoutes, agendaRoutes);
    this.deps.set(TYPES.GoalsRoutes, goalsRoutes);
    this.deps.set(TYPES.BoardRoutes, boardRoutes);
    this.deps.set(TYPES.InvoicingRoutes, invoicingRoutes);
    this.deps.set(TYPES.ExternalAgentsRoutes, externalAgentsRoutes);
    this.deps.set(TYPES.SuiteRoutes, suiteRoutes);
    this.deps.set(TYPES.CapabilitiesRoutes, capabilitiesRoutes);
    this.deps.set(TYPES.ConnectorRoutes, connectorRoutes);
    // BROWSER-CONTROL T1.1 — s2s provisioning router (built at mount time in
    // the original; here it's pre-built so the mount stays a pure resolve).
    this.deps.set(TYPES.ConnectorS2sRoutes, createConnectorS2sRoutes(connectorsModule.controller));
    this.deps.set(TYPES.WebRoutes, webRoutes);
    this.deps.set(TYPES.WorkflowRoutes, workflowRoutes);
    this.deps.set(TYPES.WorkflowHookRoutes, workflowHookRoutes);
    this.deps.set(TYPES.OracleQuotaRoutes, oracleQuotaRoutes);
    this.deps.set(TYPES.TemplateRoutes, templateRoutes);
    this.deps.set(TYPES.TemplateS2SRoutes, templateS2SRoutes);
    this.deps.set(TYPES.RecipeRoutes, recipeRoutes);
    this.deps.set(TYPES.StripeWebhookRoutes, stripeWebhookRoutes);
    // BACKOFFICE P3.2 — internal /v1/admin/_s2s/* routes (built at mount time
    // in the original; pre-built here using the boot logger to match).
    this.deps.set(TYPES.AdminS2sRoutes, createAdminS2sRoutes(dbConnection, this.logger));
    // Voice — always-on room + provider-s2s; number/call/webhook are env-gated
    // (only set when LiveKit creds parsed). Resolve all via getOptional.
    this.deps.set(TYPES.VoiceRoomRoutes, voiceRoomRoutes);
    this.deps.set(TYPES.VoiceProviderS2sRoutes, voiceProviderS2sRoutes);
    if (voiceNumberRoutes) this.deps.set(TYPES.VoiceNumberRoutes, voiceNumberRoutes);
    if (callRoutes) this.deps.set(TYPES.CallRoutes, callRoutes);
    if (livekitWebhookController) this.deps.set(TYPES.LiveKitWebhookController, livekitWebhookController);

    // Test seam: connectors-test.ts reads the live module to verify the Express
    // async-error path. Exposed on the container so server.ts can re-publish it.
    this.connectorsModule = connectorsModule;
  }

  // Test seam: connectors-test.ts reads the live module to verify the Express
  // async-error path. Production callers should treat this as opaque.
  public connectorsModule?: import('@modules/connectors').ConnectorsModule;

  async shutdown(): Promise<void> {
    const eventsBusPool = this.getOptional<import('@modules/connectors').EventsBusPool>(TYPES.EventsBusPool);
    const dbConnection = this.getOptional<Database>(TYPES.Db);
    // Parallel drain — each pool/socket is independent. allSettled so a
    // slow Redis quit doesn't block the others; the installGracefulShutdown
    // hard deadline is the upper bound.
    // closeIdempotencyStore: the global Redis socket installed at
    // setupDatabase() — leaked across SIGTERM until P0.3+.
    // closeAllRedisClients: SOTA backstop draining every Redis socket the
    // platform factory registered (denylist, cost-cap, oauth-nonce, …).
    await Promise.allSettled([
      eventsBusPool?.stop(),
      dbConnection?.close(),
      closeIdempotencyStore(),
      closeAllRedisClients(),
    ]);
  }
}

// Factory function for creating the container.
export const createContainer = (logger: Logger): DIContainer => new DIContainer(logger);
