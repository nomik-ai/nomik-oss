// 🟢 APPLICATION LAYER — HireFlowCoordinator.
//
// Orchestrates the hire-flagged approval path that NatsAgentMessagingGateway
// USED to inline (lines 1245-1283 of the pre-PR1 file). The gateway now
// delegates to this coordinator via a setter-injected port, so:
//   - The gateway shrinks (one large branch removed).
//   - Hire-specific logic lives in the application layer alongside the use
//     cases that own it.
//   - The pre-PR1 prompt-engineered "PLEASE call oracle.suggest_connector"
//     instruction is GONE — PR4's HireBlockedHandler emits the connector card
//     deterministically from the BLOCKED_FLEET_DORMANT NATS event. Until PR4
//     ships, agents still see a SHORT structured notification with the final
//     state name (no LLM instruction stuffing).

import type { Approval } from '@nomik/platform';
import { RequestHireUseCase } from '../usecases/RequestHire/RequestHireUseCase';
import { ResolveHireUseCase, ResolveHireResult } from '../usecases/ResolveHire/ResolveHireUseCase';
import { HireState } from '../../domain/hire/HireState';

export interface ResolveHireInputFromGateway {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly approval: {
    readonly id: string;
    readonly requester: string;
    readonly channelId?: string;
    readonly messageId?: string;
    readonly threadRootId?: string;
    readonly hire: {
      readonly role: string;
      readonly expertise?: readonly string[];
    };
  };
  readonly decision: 'approve' | 'deny';
  readonly reason?: string;
  readonly approver: {
    readonly userId: string;
    readonly displayName: string;
  };
}

export interface HireResolveOutcome {
  readonly result: ResolveHireResult;
  // Short, structured notification text for the gateway to deliver to the
  // requester's inbox. Deliberately free of "please do X" instructions —
  // the structured event stream is the real coordination mechanism (PR4).
  readonly requesterNotice: string;
}

export interface HireFlowPort {
  resolveHire(input: ResolveHireInputFromGateway): Promise<HireResolveOutcome>;
  /** Durable re-projection of AWAITING_APPROVAL hires as pending Approvals, so a
   *  requested hire survives KV-bucket volatility (see RequestHireUseCase). */
  listOpenHireApprovals(workspaceId: string): Promise<Approval[]>;
}

export class HireFlowCoordinator implements HireFlowPort {
  constructor(
    private readonly requestHire: RequestHireUseCase,
    private readonly resolveHireUseCase: ResolveHireUseCase,
  ) {}

  listOpenHireApprovals(workspaceId: string): Promise<Approval[]> {
    return this.requestHire.listOpenHireApprovals(workspaceId);
  }

  async resolveHire(input: ResolveHireInputFromGateway): Promise<HireResolveOutcome> {
    // 1. Race safety: ensure the HireRequest aggregate exists. The
    //    HireMaterializer watcher typically materializes within ms of the KV
    //    write, but a quick operator click can outrun it. This call is
    //    idempotent — if the watcher already materialized the hire, this is a
    //    no-op (returns alreadyExisted=true, no event re-fired).
    await this.requestHire.materializeFromApproval({
      workspaceId: input.workspaceId,
      approvalId: input.approval.id,
      // mcp-agent-server's approval KV write doesn't carry the requester's
      // display name; mirror the id (UI resolves the alias from the roster).
      requester: { userId: input.approval.requester, displayName: input.approval.requester },
      role: input.approval.hire.role,
      expertise: input.approval.hire.expertise ?? [],
      channelId: input.approval.channelId,
      messageId: input.approval.messageId,
      threadRootId: input.approval.threadRootId,
    });

    // 2. Run the lifecycle: APPROVED → PROVISIONING → (ACTIVE|BLOCKED|FAILED)
    //    or DENIED. Internally publishes a HireEvent at every transition.
    const result = await this.resolveHireUseCase.execute({
      workspaceId: input.workspaceId,
      approvalId: input.approvalId,
      decision: input.decision,
      reason: input.reason,
      approver: input.approver,
    });

    // 3. Build a SHORT structured notice for the requester. The gateway
    //    delivers it via notifyBoard; agents subscribe to their inbox and
    //    react. NO instruction-stuffing — the goal is observability for the
    //    agent that initiated the hire, not LLM control flow.
    return { result, requesterNotice: this.formatNotice(input.approval.hire.role, result, input.approver.displayName) };
  }

  private formatNotice(role: string, result: ResolveHireResult, approverName: string): string {
    switch (result.finalState) {
      case HireState.ACTIVE:
        return `Hire approved by ${approverName}. ${role} agent is running (agent=${result.agentId}, session=${result.runtimeSessionId}).`;
      case HireState.BLOCKED_FLEET_DORMANT:
        return `Hire approved by ${approverName}. ${role} agent record created (agent=${result.agentId}) but the runtime container is blocked — workspace has no active LLM connector. The connector card will appear in the originating channel.`;
      case HireState.DENIED:
        return `Hire denied by ${approverName}.`;
      case HireState.FAILED:
        return `Hire approved by ${approverName} but failed: ${result.errorMessage ?? 'unknown error'}.`;
      default:
        return `Hire state: ${result.finalState}.`;
    }
  }
}

