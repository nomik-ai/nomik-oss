// 🟢 APPLICATION LAYER — RequestHireUseCase.
//
// Called by HireController (POST /api/sandbox/hire) on behalf of an agent's
// MCP `request_agent` call. Creates the HireRequest aggregate, writes the
// approval KV record with hire metadata + back-reference, transitions to
// AWAITING_APPROVAL, persists, and publishes a hire event.
//
// Caller (mcp-agent-server) takes the returned approval data and emits the
// inline card.approval widget into the originating channel. Widget emission
// stays in the MCP layer for now (low-latency, no extra hop); a later refactor
// can move it to runtime-api if needed.

import { randomUUID } from 'crypto';

import { approvalExpiry, riskCategoryForActionKind } from '@nomik/platform';
import type { Approval, RiskCategory } from '@nomik/platform';
import { HireRequest, RequesterIdentity } from '../../../domain/hire/HireRequest';
import { HireState } from '../../../domain/hire/HireState';
import { HireRepository } from '../../../domain/hire/HireRepository';
import { buildHireEvent } from '../../../domain/hire/HireEvent';
import { HireEventPublisher } from '../../hire/HireEventPublisher';

// Hire is always categorised 'org' via the gate policy table; cache the
// lookup so we don't recompute per call.
const HIRE_RISK: RiskCategory = riskCategoryForActionKind('agent.hire') ?? 'org';

export interface RequestHireInput {
  readonly workspaceId: string;
  readonly requester: RequesterIdentity;
  readonly role: string;
  readonly expertise?: readonly string[];
  readonly reason?: string;
  readonly channelId?: string;
  readonly messageId?: string;
  readonly threadRootId?: string;
  // Operator approver — for now this is a sentinel ('operator') since the
  // operator's identity is unknown until they click. The HireRequest aggregate
  // enforces approver != requester at resolve time (H8 structural fix).
  readonly intendedApprover?: string;
}

export interface RequestHireResult {
  readonly hireId: string;
  readonly approvalId: string;
  readonly action: string;
  readonly state: string;
}

export class RequestHireUseCase {
  constructor(
    private readonly repo: HireRepository,
    private readonly publisher: HireEventPublisher,
  ) {}

  async execute(input: RequestHireInput): Promise<RequestHireResult> {
    const approvalId = `a-${randomUUID()}`;
    const hire = HireRequest.create({
      workspaceId: input.workspaceId,
      requester: input.requester,
      role: input.role,
      expertise: input.expertise,
      approvalId,
      channelId: input.channelId,
      messageId: input.messageId,
      threadRootId: input.threadRootId,
    });

    // The sanitized role (matches hire.role) is the canonical user-facing label
    // (approval summary, agent name, notifications).
    const summary = `Hire a ${hire.role}`;

    // APPROVAL-SOTA ⑤ — ONE ledger. Hire approvals are BORN in workspaces-api PG (mcp
    // request_agent POSTs the agent.hire approval there); this use case owns the hire
    // AGGREGATE only. No second (KV) approval write. listOpenHireApprovals re-derives the
    // pending Approval from the durable aggregate for any board read that needs it.

    hire.markAwaitingApproval();
    await this.repo.save(hire);
    await this.publisher.publish(buildHireEvent(hire));

    return {
      hireId: hire.id,
      approvalId,
      action: summary,
      state: hire.state,
    };
  }

  /**
   * DURABILITY (approval-flow): the KV approval bucket is volatile — a pending
   * hire's approval row can fall out of it (per-workspace bucket lifecycle /
   * eviction) while the hire_requests aggregate (Postgres) survives, leaving a
   * requested hire un-approvable. This re-projects every AWAITING_APPROVAL hire
   * from the durable aggregate as a canonical PENDING Approval, so the operator
   * never loses the ability to approve it. BoardService merges this with the KV
   * list — the KV row wins when present (it carries live status); this fills gaps.
   */
  async listOpenHireApprovals(workspaceId: string): Promise<Approval[]> {
    const hires = await this.repo.findByWorkspaceAndState(workspaceId, HireState.AWAITING_APPROVAL);
    return hires.map((hire) => this.toPendingApproval(hire));
  }

  /** Re-derive the canonical pending Approval from a hire aggregate — same shape
   *  `execute()` originally wrote to KV (summary/risk/gate/evidence/hire). */
  private toPendingApproval(hire: HireRequest): Approval {
    const summary = `Hire a ${hire.role}`;
    const evidenceSummary = hire.expertise.length
      ? `Expertise: ${[...hire.expertise].join(', ')}`
      : summary;
    const createdAt = hire.createdAt.toISOString();
    return {
      id: hire.approvalId,
      workspaceId: hire.workspaceId,
      requesterId: hire.requester.userId,
      action: { kind: 'agent.hire', summary },
      riskCategory: HIRE_RISK,
      gateLevel: 'approval',
      evidence: { summary: evidenceSummary },
      ...(hire.channelId ? { channelId: hire.channelId } : {}),
      ...(hire.messageId ? { messageId: hire.messageId } : {}),
      ...(hire.threadRootId ? { threadId: hire.threadRootId } : {}),
      status: 'pending',
      expiresAt: approvalExpiry(hire.createdAt),
      backend: 'kv',
      hire: { role: hire.role, expertise: [...hire.expertise], hireId: hire.id },
      audit: [{ at: createdAt, event: 'requested', by: hire.requester.userId }],
      createdAt,
    };
  }

  /**
   * Materialize a HireRequest from an already-written approval KV record.
   * Used by HireMaterializer (proactive KV watcher) AND by ResolveHireUseCase
   * (lazy fallback when the watcher hasn't materialized yet — eventual
   * consistency safety net). Idempotent: if a hire already exists for this
   * approvalId, returns it unchanged. The legacy mcp-agent-server path writes
   * the approval directly; this method preserves that contract without
   * requiring an mcp-agent-server refactor.
   */
  async materializeFromApproval(input: MaterializeFromApprovalInput): Promise<MaterializeResult> {
    const existing = await this.repo.findByApprovalId(input.approvalId);
    if (existing) {
      return { hireId: existing.id, alreadyExisted: true };
    }
    const hire = HireRequest.create({
      workspaceId: input.workspaceId,
      requester: input.requester,
      role: input.role,
      expertise: input.expertise,
      approvalId: input.approvalId,
      channelId: input.channelId,
      messageId: input.messageId,
      threadRootId: input.threadRootId,
    });
    // Approval KV was already written by the caller (mcp-agent-server). We
    // skip the approvalRepo.create call and transition straight to
    // AWAITING_APPROVAL — the approval and aggregate now agree.
    hire.markAwaitingApproval();
    await this.repo.save(hire);
    await this.publisher.publish(buildHireEvent(hire));
    return { hireId: hire.id, alreadyExisted: false };
  }
}

export interface MaterializeFromApprovalInput {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly requester: RequesterIdentity;
  readonly role: string;
  readonly expertise?: readonly string[];
  readonly channelId?: string;
  readonly messageId?: string;
  readonly threadRootId?: string;
}

export interface MaterializeResult {
  readonly hireId: string;
  readonly alreadyExisted: boolean;
}
