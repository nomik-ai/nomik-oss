// 🟡 INFRASTRUCTURE LAYER — HireMaterializer.
//
// Materializes a HireRequest aggregate whenever a new hire-flagged approval appears.
// NDB-0 (approval KV→PG drain): hire gates are now BORN in PG (workspaces-api
// action_approval; mcp request_agent POSTs there) and announced on the canonical
// `t.<ws>.agents.approval.transition` bus (AGENT_APPROVAL_EVENTS stream) — the DURABLE
// consumer below is the steady-state path. The legacy AGENT_APPROVALS KV watch is kept
// for ONE release as the read-shadow (pre-cutover rows replayed on attach); nothing
// writes that bucket anymore. materializeFromApproval is idempotent, so the two paths
// double-firing on a backfilled row is safe.
//
// Workspace-scoped via `pool.onFirstOpen` — the watcher attaches to each
// workspace's account-scoped NATS connection. Re-fires on connection eviction
// (idle TTL) — materializeFromApproval is idempotent so duplicate KV events
// (history=1 watch replays on attach) are safe.
//
// The race window where an operator clicks Approve before the watcher fires
// is handled by NatsAgentMessagingGateway.resolveApproval (PR1.6): the
// gateway has the approval KV record in hand and calls
// RequestHireUseCase.materializeFromApproval directly before delegating to
// ResolveHireUseCase. This watcher is the steady-state path; the gateway's
// pre-resolve materialize is the race safety net.

import { StringCodec, DeliverPolicy, type Codec } from 'nats';
import { createLogger, RetryableError, type Database } from '@nomik/platform';
import { consumeJetStream } from './consumeJetStream';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'HireMaterializer' });

import type { NatsConnectionProvider, WorkspaceNats } from './NatsConnectionProvider';
import { RequestHireUseCase } from '../../application/usecases/RequestHire/RequestHireUseCase';
import type { HireFlowPort } from '../../application/hire/HireFlowCoordinator';
import { InvalidHireTransitionError } from '../../domain/hire/HireState';

interface ApprovalKvShape {
  id: string;
  // β2c canonical KV shape: `requesterId` (was `requester`) + `threadId` (was
  // `threadRootId`). Reading the pre-v0.2 field names yielded undefined, so
  // materialize threw "requester.userId and displayName required" on EVERY hire
  // — the proactive materialize path was dead and the log spammed warnings.
  requesterId: string;
  // The resolving human (present on `approved`/`denied` transitions; absent on
  // the `pending` creation event). Drives the resolution half below.
  approverId?: string;
  channelId?: string;
  messageId?: string;
  threadId?: string;
  hire?: {
    role: string;
    expertise?: string[];
  };
}

export class HireMaterializer {
  private readonly sc: Codec<string> = StringCodec();
  private started = false;

  constructor(
    private readonly pool: NatsConnectionProvider,
    private readonly requestHire: RequestHireUseCase,
    // Used to bind RLS context per materialize — the KV watch loop runs
    // outside any request, so the use case's repo.save would otherwise hit
    // hire_requests' FORCEd INSERT policy (app.current_workspace = NULL).
    private readonly db: Database,
    // Drives the RESOLUTION half of a PG-born hire. workspaces-api settles the
    // approval row (it can't provision an agent — that lives behind runtime-api)
    // and announces the decision on the same transition bus; this consumer runs
    // the lifecycle that actually creates the agent.
    private readonly hireFlow: HireFlowPort,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.pool.onFirstOpen(async (ws) => {
      await this.watchWorkspace(ws);
    });
  }

  private async watchWorkspace(ws: WorkspaceNats): Promise<void> {
    const wsId = ws.workspaceId;
    const js = ws.jetstream();

    // NDB-0 — the steady-state path: PG-born hires arrive on the canonical transition bus.
    // This durable owns the FULL hire lifecycle off the bus, both halves:
    //   - `pending`             → materialize the HireRequest aggregate.
    //   - `approved` / `denied` → run the resolution lifecycle (APPROVED →
    //     PROVISIONING → ACTIVE | … or DENIED). workspaces-api settles the PG
    //     approval row but CANNOT provision an agent (agents live behind
    //     runtime-api), so this is the step that actually creates the hire.
    // DURABLE (a hire raised while runtime-api is down must process on restart);
    // transient failures nak with bounded redelivery (RetryableError), so a DB
    // blip can't silently drop a hire. An already-resolved hire (redelivery
    // after the decision ran) surfaces InvalidHireTransitionError and is acked.
    await consumeJetStream({
      ws,
      stream: 'AGENT_APPROVAL_EVENTS',
      durable: 'hire_materializer',
      filterSubject: `t.${wsId}.agents.approval.transition`,
      deliverPolicy: DeliverPolicy.New,
      label: 'hireMaterializer',
      handleMessage: async (m) => {
        let ev: any = null;
        try { ev = JSON.parse(this.sc.decode(m.data)); } catch { return; } // malformed — ack
        const record = ev?.record;                   // full canonical record (ApprovalNotifier)
        if (!record?.hire?.role) return;             // non-hire approval / record-less publish
        try {
          if (ev.to === 'pending') {
            await this.materialize(wsId, record);
          } else if (ev.to === 'approved' || ev.to === 'denied') {
            await this.resolveFromTransition(wsId, record, ev.to, typeof ev.reason === 'string' ? ev.reason : undefined);
          }
          // Other states (carrying-out / executed / failed / cancelled /
          // expired) are mirrors WE emit from the lifecycle below — not ours
          // to re-act on.
        } catch (err) {
          // Redelivery of an already-settled hire is benign — ack, don't loop.
          if (err instanceof InvalidHireTransitionError) return;
          throw new RetryableError(err instanceof Error ? err.message : String(err));
        }
      },
    });

    // APPROVAL-SOTA ⑤ — the one-release KV read-shadow watch is RETIRED. The durable
    // transition consumer above is the sole hire-lifecycle driver (PG-born approvals
    // on the canonical t.<ws>.agents.approval.transition bus).
  }

  /** Idempotent materialize. RLS bound per call — the consumer runs outside any request. */
  private async materialize(wsId: string, record: ApprovalKvShape): Promise<void> {
    const result = await this.db.runInWorkspace({ workspaceId: wsId }, () =>
      this.requestHire.materializeFromApproval({
        workspaceId: wsId,
        approvalId: record.id,
        // The canonical record stamps `requesterId` with the requesting principal's id; we
        // don't carry the display name here, so we mirror the id. Downstream UI resolves
        // the alias from the roster.
        requester: { userId: record.requesterId, displayName: record.requesterId },
        role: record.hire!.role,
        expertise: record.hire!.expertise ?? [],
        channelId: record.channelId,
        messageId: record.messageId,
        threadRootId: record.threadId,
      }),
    );
    if (!result.alreadyExisted) {
      logger.info(`HireMaterializer[ws=${wsId}] materialized hire ${result.hireId} from approval ${record.id}`);
    }
  }

  /** Resolution half — map the canonical approval record to the hire-flow input and drive
   *  the lifecycle (APPROVED → PROVISIONING → ACTIVE | BLOCKED | FAILED, or DENIED). This is
   *  the step NDB-0 left dangling: workspaces-api's PG resolve route settles the approval but
   *  can't provision an agent, so the `approved` transition must be picked up HERE.
   *  RLS-bound per call (the consumer runs outside any request). resolveHire re-materializes
   *  first, so this stands alone even if the `pending` event was never seen. */
  private async resolveFromTransition(
    wsId: string,
    record: ApprovalKvShape,
    to: 'approved' | 'denied',
    reason?: string,
  ): Promise<void> {
    // The resolving human's display name isn't on the wire here; mirror the id
    // (the UI resolves the alias from the roster) — same convention as materialize.
    const approverId = record.approverId ?? 'system';
    const result = await this.db.runInWorkspace({ workspaceId: wsId }, () =>
      this.hireFlow.resolveHire({
        workspaceId: wsId,
        approvalId: record.id,
        approval: {
          id: record.id,
          requester: record.requesterId,
          channelId: record.channelId,
          messageId: record.messageId,
          threadRootId: record.threadId,
          hire: { role: record.hire!.role, expertise: record.hire!.expertise ?? [] },
        },
        decision: to === 'approved' ? 'approve' : 'deny',
        reason,
        approver: { userId: approverId, displayName: approverId },
      }),
    );
    logger.info(
      `HireMaterializer[ws=${wsId}] resolved hire ${result.result.hireId} from approval ${record.id} → ${result.result.finalState}`,
    );
  }
}
