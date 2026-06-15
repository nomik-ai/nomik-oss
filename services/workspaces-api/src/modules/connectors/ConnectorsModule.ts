// 🔵 APPLICATION LAYER - WS4 Phase 1 module wrapper.
//
// Single construction site so workspaces-api/server.ts wires one object. The
// trigger engine (AutomationRunner) is dev-safe — start() catches the no-
// NATS case internally and logs without throwing, so a process running
// without NATS still serves the HTTP surface (rules persist; firing resumes
// when NATS comes back via a restart).

import type { Logger } from 'winston';
import type { JetStreamClient, NatsConnection } from 'nats';
import { Database } from '@nomik/platform';
import { ConnectorsController } from './ConnectorsController';
import { PostgresConnectorRepository } from './PostgresConnectorRepository';
import { PostgresAutomationRepository } from './PostgresAutomationRepository';
import type { ConnectorRepository } from './domain/ConnectorRepository';
import type { AutomationRepository } from './domain/AutomationRepository';
import { appEnv } from '../../infrastructure/config/environment';
import { AutomationRunner, type AutomationRunnerOptions } from './AutomationRunner';
import { InboundWebhookController } from './InboundWebhookController';
import type { EventsBusPool } from './EventsBusPool';
import { ConnectorActionBroker, type ConnectorActionBrokerOptions } from './ConnectorActionBroker';
import type { AuditLogService } from '../audit';
import { startAuditRetentionWorker, type AuditRetentionWorkerOptions } from './webhooks/auditRetention';
import { ConnectorActivationPublisher } from './ConnectorActivationPublisher';
import { ConnectorRevocationPublisher } from './ConnectorRevocationPublisher';
import { publishMoneySpent, type MandateSpend } from './notifySpend';
import { GoogleInboxPoller } from './adapters/google_workspace/GoogleInboxPoller';
import { AgendaCalendarMirror } from '../agenda/infrastructure/AgendaCalendarMirror';
import { PostgresAgendaRepository } from '../agenda/infrastructure/PostgresAgendaRepository';

/** Receiver-facing bus shape; matches the InboundWebhookController's local
 *  NatsBus interface structurally. EventsBusPool returns this; the stub
 *  default returns null so the receiver no-ops cleanly. */
type GetBus = (workspaceId: string) => Promise<{ nc: NatsConnection; js?: JetStreamClient } | null>;

export interface ConnectorsModuleOptions {
  /** Per-workspace NATS pool — when provided, both the inbound webhook
   *  receiver (publish path) and AutomationRunner (subscribe path) switch
   *  to per-workspace account-authed connections + durable JetStream
   *  consumers. Omit and both surfaces fall back to dev-mode no-op /
   *  single-connection core sub. */
  eventsBusPool?: EventsBusPool;
  /** Override for tests — supplies just the receiver bus without a pool. */
  getBus?: GetBus;
  /** Shared audit-log service. Connector CRUD events (create/derive/oauth-
   *  callback/revoke) write rows to `workspace.workspace_audit_log` via this
   *  service per WS-CONNECTORS-platform.md §Audit. Omit in tests that don't
   *  exercise the audit path; production wiring (server.ts) always passes it. */
  auditLogService?: AuditLogService;
  /** NOTIFICATION-ENGINE — the WS8 ingest funnel, so a connector-not-connected
   *  dispatch failure surfaces a real "connect X" notification. Same shape the
   *  broker gets; optional (dev/tests omit it → no connector notifications). */
  notifications?: {
    ingestEvent(event: import('@nomik/platform/events').EventEnvelope, eventRef: string, payload?: unknown): Promise<unknown>;
  };
}

export class ConnectorsModule {
  readonly connectorRepo: ConnectorRepository;
  readonly automationRepo: AutomationRepository;
  readonly controller: ConnectorsController;
  readonly webhookController: InboundWebhookController;
  /** Phase E C9 — present when a pool is wired; absent in dev mode without
   *  NATS_OPERATOR_SEED (matches the receiver / runner / broker no-op pattern). */
  readonly systemHealthController: import('./SystemHealthController').SystemHealthController;
  private runner: AutomationRunner | null = null;
  private broker: ConnectorActionBroker | null = null;
  /** Tier 4 — audit log retention worker. Started in start() alongside the
   *  runner + broker; stop() releases the timer. */
  private retentionStop: (() => void) | null = null;
  /** Google Workspace inbound poller — only runs in pool mode (needs the
   *  per-workspace bus to publish events). Renews tokens + republishes Gmail/
   *  Calendar changes as `t.<ws>.events.*.google_workspace`. */
  private googlePoller: GoogleInboxPoller | null = null;
  private readonly pool: EventsBusPool | null;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    opts: ConnectorsModuleOptions = {},
  ) {
    this.connectorRepo = new PostgresConnectorRepository(db);
    this.automationRepo = new PostgresAutomationRepository(db);
    this.pool = opts.eventsBusPool ?? null;
    // PR3 — publisher fires `t.<wsId>.connector.activated` after every
    // successful binding insert. Stays optional so dev-mode without
    // EventsBusPool keeps booting; the periodic StuckAgentReconciler picks
    // up the slack in that path.
    const activationPublisher = this.pool
      ? new ConnectorActivationPublisher(this.pool, logger)
      : undefined;
    // Sibling of activationPublisher — fires `t.<wsId>.connector.revoked`
    // on binding DELETE so the mcp-agent-server's connectors-registry
    // hot-reload subscriber drops the revoked binding's MCP tools from
    // active sessions. Pool-mode only; dev gets undefined ⇒ revoke still
    // works, MCP tools refresh on next session start instead.
    const revocationPublisher = this.pool
      ? new ConnectorRevocationPublisher(this.pool, logger)
      : undefined;
    // ACTION-APPROVAL-GATE.md P3 — wakes the requester + posts a channel receipt
    // on resolve. Pool-mode only (mirrors activationPublisher); dev without NATS
    // gets undefined ⇒ resolve still works, just no wake/receipt.
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7 — this is the OPERATOR-RESOLVE notifier
    // (record.approverId is set), so it's the path that benefits from the cross-service waker mint:
    // a resumed agent may use the RESOLVING human's PERSONAL connector. Best-effort, fail-closed.
    const wakerClient = new (require('../approvals/RuntimeWakerAssertionClient') as typeof import('../approvals/RuntimeWakerAssertionClient')).RuntimeWakerAssertionClient(logger);
    const approvalNotifier = this.pool
      ? new (require('../approvals/ApprovalNotifier') as typeof import('../approvals/ApprovalNotifier')).ApprovalNotifier(this.pool, logger, (input) => wakerClient.mintAssertion(input))
      : undefined;
    // GOVERNANCE — alerts the operator when an agent pays autonomously under a
    // mandate (money.spent → notifications inbox). Pool-mode only; dev without
    // NATS gets undefined ⇒ the payment still works, just no alert. Publishes on
    // the workspace's own account bus (where the notifications subscriber listens).
    const spendPool = this.pool;
    const mandateSpendPublisher = spendPool
      ? {
          async publish(workspaceId: string, spend: MandateSpend): Promise<void> {
            const bus = await spendPool.getBus(workspaceId);
            if (bus?.nc) publishMoneySpent(bus, workspaceId, spend, new Date().toISOString());
          },
        }
      : undefined;
    // SOTA hire path — workspaces-api owns the agent.hire PG approval and provisions the agent
    // SYNCHRONOUSLY via runtime-api on Approve (no NATS hop), then mirrors the terminal state
    // onto the row so the card animates Approve → Hiring → Joined. Needs the NATS pool (to publish
    // the carrying-out/executed transitions for the live card); without it, the runtime-api
    // HireMaterializer NATS fallback still provisions, just not instantly.
    const hireResolver = this.pool
      ? new (require('../approvals/HireApprovalResolver') as typeof import('../approvals/HireApprovalResolver')).HireApprovalResolver(
          db,
          new (require('../approvals/RuntimeHireClient') as typeof import('../approvals/RuntimeHireClient')).RuntimeHireClient(logger),
          approvalNotifier,
          logger,
        )
      : undefined;
    this.controller = new ConnectorsController(db, this.connectorRepo, this.automationRepo, opts.auditLogService, activationPublisher, approvalNotifier, revocationPublisher, mandateSpendPublisher, hireResolver, opts.notifications);
    // Receiver-side wiring — prefer explicit getBus override, fall back to
    // the pool's bound accessor, then the null stub.
    const getBus: GetBus = opts.getBus
      ?? (this.pool ? (wsId: string) => this.pool!.getBus(wsId) : async () => null);
    this.webhookController = new InboundWebhookController({ db, logger, getBus });
    const { SystemHealthController } = require('./SystemHealthController') as typeof import('./SystemHealthController');
    this.systemHealthController = new SystemHealthController({
      pool: this.pool ?? undefined,
      logger,
    });
  }

  /** Start the NATS trigger engine + action broker. Idempotent.
   *
   *  - Runner subscribes `t.<ws>.events.>` → matches rules → publishes
   *    `t.<ws>.automations.<rule>.fired` (durable JS publish in pool mode).
   *  - Broker subscribes `t.<ws>.automations.*.fired` → dispatches
   *    `connector.action` variants in-process via the shared actionDispatcher,
   *    writes a `workspace.automation_execution` row.
   *
   *  The broker only runs in pool mode (per-workspace account isolation is a
   *  hard requirement for cross-tenant safety). When no pool is provided the
   *  broker stays null and rule firings remain pub-only — same legacy
   *  behaviour as before Tier 1.1. */
  async start(
    runnerOpts: AutomationRunnerOptions = {},
    brokerOpts: ConnectorActionBrokerOptions = {},
    retentionOpts: AuditRetentionWorkerOptions = {},
  ): Promise<void> {
    if (this.runner) return;
    const merged: AutomationRunnerOptions = {
      ...runnerOpts,
      eventsBusPool: runnerOpts.eventsBusPool ?? this.pool ?? undefined,
    };
    this.runner = new AutomationRunner(this.db, this.automationRepo, this.logger, merged);
    await this.runner.start();
    if (this.pool) {
      this.broker = new ConnectorActionBroker(this.db, this.pool, this.logger, brokerOpts);
      await this.broker.start();
    }
    // Tier 4 — start the audit-log retention worker. Runs on a 6h cadence
    // by default; configurable via CONNECTOR_AUDIT_RETENTION_DAYS env var
    // (default 90 days). Dev-safe: a prune failure logs + retries on the
    // next interval, never crashes.
    this.retentionStop = startAuditRetentionWorker(this.db, this.logger, retentionOpts);
    // Google Workspace inbound poller — pool mode only (needs the per-workspace
    // bus to publish). GOOGLE_WORKSPACE_POLL=0 disables; interval is tunable.
    if (this.pool && appEnv.connectors.googleWorkspacePollEnabled) {
      const intervalMs = appEnv.connectors.googleWorkspacePollIntervalMs;
      // A1 — feed the calendar half of the poll into the Agenda time-plane mirror
      // (workspace.calendar_event). Runs under the same per-binding runInWorkspace context,
      // so the upsert is RLS-bound. Gmail polling is unaffected.
      const calendarMirror = new AgendaCalendarMirror(new PostgresAgendaRepository(this.db, this.logger), this.logger);
      this.googlePoller = new GoogleInboxPoller(
        this.db,
        this.logger,
        this.pool,
        { calendarMirror, ...(Number.isFinite(intervalMs) && intervalMs > 0 ? { intervalMs } : {}) },
      );
      this.googlePoller.start();
    }
  }

  async stop(): Promise<void> {
    if (this.googlePoller) {
      this.googlePoller.stop();
      this.googlePoller = null;
    }
    if (this.retentionStop) {
      this.retentionStop();
      this.retentionStop = null;
    }
    if (this.broker) {
      await this.broker.stop();
      this.broker = null;
    }
    if (!this.runner) return;
    await this.runner.stop();
    this.runner = null;
  }

  /** Test seam — expose the runner so tests can read firings() / inject a
   *  shared NatsConnection. Production code should treat the runner as opaque. */
  getRunner(): AutomationRunner | null {
    return this.runner;
  }

  /** Test seam — expose the broker so tests can poll executions() without
   *  sleeping. Production code should treat the broker as opaque. */
  getBroker(): ConnectorActionBroker | null {
    return this.broker;
  }

  /** Tier 1.3 hot-add entry point. Call this from the workspace-create flow
   *  AFTER the workspace row + NATS account seed are persisted. Idempotent.
   *  Returns true when the workspace is now attached to the pool (either
   *  freshly or already present), false when no pool is wired (dev mode
   *  without NATS_OPERATOR_SEED) or attach failed at the broker level
   *  (logged inside the pool). The runner + broker hot-add their pumps
   *  via the pool's onAttach observer fan-out — no extra wiring needed
   *  here. */
  async attachWorkspace(workspaceId: string, seedCiphertext: string): Promise<boolean> {
    if (!this.pool) return false;
    const bus = await this.pool.attachWorkspace(workspaceId, seedCiphertext);
    return bus !== null;
  }
}
