// 🟢 APPLICATION LAYER — ResolveHireUseCase.
//
// Called by the existing /approvals/:id/resolve route when the underlying
// approval carries a hire back-reference. Replaces the inline hire dispatch
// in NatsAgentMessagingGateway.resolveApproval (the prompt-engineered
// "PLEASE call oracle.suggest_connector" instruction-stuffing path is GONE
// — channel-targeted connector cards are now emitted by PR4's
// HireBlockedHandler subscribed to the BLOCKED_FLEET_DORMANT NATS event).
//
// Lifecycle on approve:
//   AWAITING_APPROVAL → APPROVED → PROVISIONING → (ACTIVE | BLOCKED_FLEET_DORMANT | FAILED)
// On deny:
//   AWAITING_APPROVAL → DENIED
//
// Every transition saves to PG and publishes a hire event in lockstep — so a
// crash mid-transition leaves a consistent view (the next state never appears
// without the previous one having been committed).

import { HireRepository } from '../../../domain/hire/HireRepository';
import { HireRequest, RequesterIdentity, SelfApprovalError } from '../../../domain/hire/HireRequest';
import { buildHireEvent } from '../../../domain/hire/HireEvent';
import { HireState } from '../../../domain/hire/HireState';
import { AgentsApiHireClient } from '../../hire/AgentsApiHireClient';
import { HireEventPublisher } from '../../hire/HireEventPublisher';

export interface ResolveHireInput {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
  readonly approver: RequesterIdentity;
}

export interface ResolveHireResult {
  readonly hireId: string;
  readonly finalState: string;
  readonly agentId?: string;
  readonly runtimeSessionId?: string;
  readonly errorMessage?: string;
}

export class ResolveHireUseCase {
  constructor(
    private readonly repo: HireRepository,
    private readonly hireClient: AgentsApiHireClient,
    private readonly publisher: HireEventPublisher,
  ) {}

  async execute(input: ResolveHireInput): Promise<ResolveHireResult> {
    // The hire MUST exist before resolve. Two paths get it there:
    //  - HireMaterializer (KV watcher) — proactive, typical case
    //  - The caller (HireFlowCoordinator) calls
    //    RequestHireUseCase.materializeFromApproval(record) BEFORE resolve
    //    when the watcher hasn't caught up — eliminates the race.
    const hire = await this.repo.findByApprovalId(input.approvalId);
    if (!hire) {
      throw new Error(`No HireRequest found for approval ${input.approvalId}`);
    }
    if (hire.workspaceId !== input.workspaceId) {
      // RLS would normally prevent this read at all — defense in depth.
      throw new Error(`HireRequest ${hire.id} does not belong to workspace ${input.workspaceId}`);
    }

    // APPROVAL-SOTA ⑤ — ONE ledger. The approval is the workspaces-api PG row: resolved
    // there by the resolve endpoint and mirrored Approve → Hiring → Joined onto PG by
    // HireApprovalResolver (the synchronous LIVE path, which calls THIS use case via
    // /_s2s/hire/provision and mirrors off the returned terminal state). The hire aggregate
    // below is the source of truth for provisioning; the aggregate's own markApproved is
    // the idempotent race guard. No second (KV) approval ledger.

    try {
      if (input.decision === 'deny') {
        hire.markDenied(input.approver, input.reason);
        await this.repo.save(hire);
        await this.publisher.publish(buildHireEvent(hire));
        return { hireId: hire.id, finalState: hire.state };
      }

      hire.markApproved(input.approver);
      await this.repo.save(hire);
      await this.publisher.publish(buildHireEvent(hire));
    } catch (err) {
      if (err instanceof SelfApprovalError) {
        // H8 structural guard fired — operator equals requester. Mark FAILED so
        // subscribers see the terminal state; KV record is already resolved
        // (cleanup left to a later sweep — denial would be more accurate but
        // re-resolve isn't supported by the gateway today).
        hire.markFailed(err.message);
        await this.repo.save(hire);
        await this.publisher.publish(buildHireEvent(hire));
        return { hireId: hire.id, finalState: hire.state, errorMessage: err.message };
      }
      throw err;
    }

    return await this.runProvisioning(hire);
  }

  /**
   * StuckAgentReviver hook (PR3) — when a connector activates, the subscriber
   * looks up BLOCKED_FLEET_DORMANT hires and replays provisioning. The
   * reviver calls this directly; resolveApproval doesn't fire twice.
   */
  async retryProvisioning(hireId: string): Promise<ResolveHireResult> {
    const hire = await this.repo.findById(hireId);
    if (!hire) throw new Error(`No HireRequest ${hireId}`);
    if (hire.state !== HireState.BLOCKED_FLEET_DORMANT) {
      throw new Error(`HireRequest ${hireId} cannot retry from state ${hire.state}`);
    }
    return await this.runProvisioning(hire);
  }

  private async runProvisioning(hire: HireRequest): Promise<ResolveHireResult> {
    hire.markProvisioning();
    await this.repo.save(hire);
    await this.publisher.publish(buildHireEvent(hire));

    // APPROVAL-SOTA ⑤ — the PG approval's Approve → Hiring → Joined animation is mirrored
    // by HireApprovalResolver (workspaces-api) off the terminal state THIS use case returns;
    // the hire aggregate is the durable provisioning truth. No second (KV) approval mirror.

    try {
      // The approver is the operator who clicked — agents-api uses it for the
      // audit trail (`requestedBy.userId` flows into the agent's owner_id).
      const approver = hire.approver;
      if (!approver) {
        throw new Error(`HireRequest ${hire.id} is in PROVISIONING without an approver — invariant violation`);
      }
      const result = await this.hireClient.hire({
        workspaceId: hire.workspaceId,
        role: hire.role,
        expertise: [...hire.expertise],
        requestedBy: { userId: approver.userId, displayName: approver.displayName },
      });

      if (result.runtimeSessionId) {
        hire.markActive(result.agentId, result.runtimeSessionId);
        await this.repo.save(hire);
        await this.publisher.publish(buildHireEvent(hire));
        return {
          hireId: hire.id,
          finalState: hire.state,
          agentId: result.agentId,
          runtimeSessionId: result.runtimeSessionId,
        };
      }

      // Fleet-dormant — agent row created but no session. HireBlockedHandler
      // listens for this event and emits a card.connect into the originating
      // channel; StuckAgentReviver later replays runProvisioning when a
      // connector activates. The approval stays in `carrying-out` until the
      // retry resolves (no markFailed here — BLOCKED is a transient block,
      // not a terminal failure).
      hire.markBlockedFleetDormant(result.agentId);
      await this.repo.save(hire);
      await this.publisher.publish(buildHireEvent(hire));
      return {
        hireId: hire.id,
        finalState: hire.state,
        agentId: result.agentId,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hire.markFailed(message);
      await this.repo.save(hire);
      await this.publisher.publish(buildHireEvent(hire));
      return {
        hireId: hire.id,
        finalState: hire.state,
        errorMessage: message,
      };
    }
  }
}
