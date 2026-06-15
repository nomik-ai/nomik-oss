// 🔵 APPLICATION — synchronous agent.hire resolution (the instant-kickoff path).
//
// SINGLE SOURCE OF TRUTH: the workspaces-api PG approval row. When ANY surface (channel card,
// approvals dock, goal hub) approves an agent.hire, the resolve endpoint has already flipped the
// row to approved/denied; THIS drives the rest synchronously so the card animates live from one
// authoritative state:
//
//   approve → markCarryingOut (card: "Hiring…") → s2s provision (runtime-api creates the agent NOW)
//           → ACTIVE   → markExecuted {agentId} (card: "Joined ✅")
//           → FAILED   → markFailed              (card: "Failed")
//           → BLOCKED  → stays carrying-out; HireBlockedHandler posts the connect card
//   deny    → row already 'denied'; settle the runtime aggregate + notify the requester
//
// Every PG transition is published (notifyTransition / notifyResolved) so the events-WS fan-out
// updates the card without polling. The legacy NATS `approved` consumer (runtime-api
// HireMaterializer) stays as a pure idempotent FALLBACK if this s2s call can't be made.

import type { Database, ApprovalRecord } from '@nomik/platform';
import type { Logger } from 'winston';
import { ActionApprovalRepository } from './ActionApprovalRepository';
import type { RuntimeHireClient, ProvisionHireInput } from './RuntimeHireClient';
import type { ApprovalNotifier } from './ApprovalNotifier';

export class HireApprovalResolver {
  private readonly repo: ActionApprovalRepository;

  constructor(
    private readonly db: Database,
    private readonly runtimeHire: RuntimeHireClient,
    private readonly notifier?: ApprovalNotifier,
    private readonly logger?: Logger,
  ) {
    this.repo = new ActionApprovalRepository(db);
  }

  /** Drive a freshly-resolved agent.hire approval to its terminal PG state. The caller has
   *  ALREADY flipped the row (approved/denied) and runs inside the request's RLS scope. Returns
   *  the final record so the HTTP response carries the resolved state. Never throws — a provision
   *  failure becomes a `failed` approval, not a 500. */
  async resolve(record: ApprovalRecord, decision: 'approve' | 'deny'): Promise<ApprovalRecord> {
    const input = this.toInput(record, decision);

    if (decision === 'deny') {
      // Row is already 'denied'. Settle the runtime hire aggregate (AWAITING_APPROVAL → DENIED)
      // best-effort, then wake the requester. No carry-out.
      await this.runtimeHire
        .provision(input)
        .catch((err) => this.logger?.warn?.('hire deny settle failed (best-effort)', { approvalId: record.id, err: String(err) }));
      void this.notifier?.notifyResolved(record);
      return record;
    }

    // approve — flip to carrying-out FIRST so the card shows "Hiring…" the instant the click lands,
    // before the (seconds-long) container start.
    const carrying = (await this.repo.markCarryingOut(record.id)) ?? record;
    void this.notifier?.notifyTransition(carrying);

    let result;
    try {
      result = await this.runtimeHire.provision(input);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger?.warn?.('hire provision call failed', { approvalId: record.id, err: detail });
      const failed = (await this.repo.markFailed(record.id, `hire provisioning failed: ${detail}`)) ?? carrying;
      void this.notifier?.notifyResolved(failed);
      return failed;
    }

    if (result.state === 'ACTIVE') {
      const executed =
        (await this.repo.markExecuted(record.id, {
          agentId: result.agentId,
          runtimeSessionId: result.runtimeSessionId,
          role: record.hire?.role,
        })) ?? carrying;
      void this.notifier?.notifyResolved(executed);
      return executed;
    }

    if (result.state === 'FAILED') {
      const failed = (await this.repo.markFailed(record.id, result.errorMessage ?? 'hire failed')) ?? carrying;
      void this.notifier?.notifyResolved(failed);
      return failed;
    }

    // BLOCKED_FLEET_DORMANT (or any non-terminal) — the agent record exists but the runtime can't
    // start yet (workspace has no active LLM connector). Leave the approval at carrying-out;
    // HireBlockedHandler posts the connect card and StuckAgentReviver resumes it when a provider
    // activates. Publish the carrying-out transition so the card reflects "Hiring…/blocked".
    void this.notifier?.notifyTransition(carrying);
    return carrying;
  }

  private toInput(record: ApprovalRecord, decision: 'approve' | 'deny'): ProvisionHireInput {
    const approverId = record.approverId || 'system';
    return {
      workspaceId: record.workspaceId,
      approvalId: record.id,
      decision,
      approver: { userId: approverId, displayName: approverId },
      requesterId: record.requesterId,
      channelId: record.channelId,
      messageId: record.messageId,
      threadRootId: record.threadId,
      hire: { role: record.hire?.role ?? 'agent', expertise: [...(record.hire?.expertise ?? [])] },
    };
  }
}
