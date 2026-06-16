// 🔵 APPLICATION LAYER — workflows module wrapper (single construction site).
//
// Mirrors modules/connectors/ConnectorsModule.ts: server.ts wires one object
// and gets the repo + the runner. Phase 2b adds an HTTP controller off the
// same shape.
//
// Idempotent start/stop so server boot and test teardown are symmetric.

import type { Logger } from 'winston';
import type { Database } from '@nomik/platform';
import type { EventsBusPool } from '../../connectors/EventsBusPool';
import type { ConnectorRepository } from '../../connectors/domain/ConnectorRepository';
import type { SearchKnowledgeUseCase } from '../../knowledge/application/SearchKnowledgeUseCase';
import type { WriteKnowledgeUseCase } from '../../knowledge/application/WriteKnowledgeUseCase';
import { PostgresWorkflowRepository } from '../infrastructure/PostgresWorkflowRepository';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import { ApprovalNotifier } from '../../approvals/ApprovalNotifier';
import { WorkflowRunner, type WorkflowRunnerOptions } from '../infrastructure/WorkflowRunner';
import { WorkflowsController } from '../presentation/WorkflowsController';
import { WorkflowEventTrigger } from './WorkflowEventTrigger';

export class WorkflowsModule {
  readonly workflowRepo: WorkflowRepository;
  readonly controller: WorkflowsController;
  private runner: WorkflowRunner | null = null;
  private eventTrigger: WorkflowEventTrigger | null = null;

  constructor(
    private readonly db: Database,
    private readonly connectorRepo: ConnectorRepository,
    private readonly logger: Logger,
  ) {
    this.workflowRepo = new PostgresWorkflowRepository(db);
    this.controller = new WorkflowsController(db, this.workflowRepo, () => this.runner);
  }

  /** Start the workflow runner in per-tenant pool mode. The runner reuses the
   *  shared EventsBusPool (one authenticated connection per workspace account)
   *  rather than opening its own — see WORKFLOW-RUNNER-NATS-ISOLATION.
   *
   *  Dev-safe: when no pool is provided (NATS_OPERATOR_SEED unset), the runner
   *  is NOT constructed; the HTTP surface keeps serving and run dispatch
   *  rejects cleanly via the controller's null-runner path until the broker is
   *  configured. Matches the CostConsumer / AutomationRunner gating. */
  async start(opts: {
    eventsBusPool?: EventsBusPool;
    approvalPollMs?: number;
    knowledgeSearch?: SearchKnowledgeUseCase;
    knowledgeWrite?: WriteKnowledgeUseCase;
    /** OPERATOR-NOTIFY — wired to the notification engine so the `notify` step
     *  reaches the operator's inbox + push/email. The Container injects it. */
    emitNotice?: WorkflowRunnerOptions['emitNotice'];
  } = {}): Promise<void> {
    if (this.runner) return;
    if (!opts.eventsBusPool) {
      this.logger.warn?.(
        'workflow runner NOT started — no EventsBusPool (NATS_OPERATOR_SEED unset); run dispatch will reject until configured',
      );
      return;
    }
    this.runner = new WorkflowRunner(this.db, this.workflowRepo, this.connectorRepo, this.logger, {
      eventsBusPool: opts.eventsBusPool,
      approvalPollMs: opts.approvalPollMs,
      knowledgeSearch: opts.knowledgeSearch,
      knowledgeWrite: opts.knowledgeWrite,
      emitNotice: opts.emitNotice,
      // NDB-0 (final drain) — workflow-step gates are born in PG; this announces their
      // pending transition so the operator badge/queue light up live (fail-soft).
      approvalNotifier: new ApprovalNotifier(opts.eventsBusPool, this.logger),
    });
    await this.runner.start();

    // Event-driven ingress (§2.A): bridge connector events → webhook-triggered
    // workflows. Additive parallel consumer of t.*.events.> (distinct durable
    // from AutomationRunner). Started after the runner so a fired event always
    // finds a runner to dispatch into.
    this.eventTrigger = new WorkflowEventTrigger(
      () => this.runner,
      this.workflowRepo,
      this.logger,
      { eventsBusPool: opts.eventsBusPool },
    );
    await this.eventTrigger.start();
  }

  async stop(): Promise<void> {
    if (this.eventTrigger) {
      await this.eventTrigger.stop();
      this.eventTrigger = null;
    }
    if (!this.runner) return;
    await this.runner.stop();
    this.runner = null;
  }

  /** Test seam — expose the runner so tests can inject a shared
   *  NatsConnection and observe run state via getRun(). */
  getRunner(): WorkflowRunner | null {
    return this.runner;
  }
}
