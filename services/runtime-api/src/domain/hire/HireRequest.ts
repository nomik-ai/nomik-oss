// DOMAIN LAYER — HireRequest aggregate root.
//
// Owns the lifecycle from `request_agent` MCP call to active agent (or visible
// block on missing provider). Replaces the implicit state derived from joining
// approval-KV + agent-PG + inbox-text across 4 services.
//
// State machine: see HireState.ts. Every transition method asserts the source
// state, mutates the aggregate, and records the per-state timestamp. Repository
// is responsible for persisting; NATS publish happens in the application layer
// after a successful save (so PG + events stay consistent).

import { randomUUID } from 'crypto';
import {
  HireState,
  HireStateValue,
  InvalidHireTransitionError,
  canTransition,
} from './HireState';

export interface RequesterIdentity {
  readonly userId: string; // For agent-initiated hires this is the agent's userId
  readonly displayName: string;
}

const NAME_MAX_LENGTH = 100;

// Sanitization moved here from agents-api/_s2s/hire (was H9 — fired too late,
// the approval KV already held the raw "CFO — Chief Financial Officer" name
// while the persisted agent name became "CFO - Chief Financial Officer"). Now
// the role on the aggregate is sanitized at creation, so every downstream
// consumer (approval card label, agent name, notifications) reads the same
// canonical value.
export function sanitizeRoleName(raw: string): string {
  return raw
    .replace(/[‐-―−]/g, '-') // unicode dashes → ASCII hyphen
    .replace(/[^A-Za-z0-9 -]/g, ' ') // disallowed chars → space
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX_LENGTH);
}

export class SelfApprovalError extends Error {
  constructor(public readonly requester: string) {
    super(`Approver must differ from requester (${requester}) — self-approval is forbidden`);
    this.name = 'SelfApprovalError';
  }
}

export interface HireRequestProps {
  readonly id: string;
  readonly workspaceId: string;
  readonly requester: RequesterIdentity;
  readonly role: string;
  readonly expertise: readonly string[];
  readonly approvalId: string;
  readonly channelId?: string;
  readonly messageId?: string;
  readonly threadRootId?: string;
  state: HireStateValue;
  approver?: RequesterIdentity;
  denyReason?: string;
  errorMessage?: string;
  agentId?: string;
  runtimeSessionId?: string;
  readonly createdAt: Date;
  updatedAt: Date;
  approvedAt?: Date;
  deniedAt?: Date;
  provisioningStartedAt?: Date;
  blockedAt?: Date;
  activeAt?: Date;
  failedAt?: Date;
}

export class HireRequest {
  private constructor(private readonly props: HireRequestProps) {}

  // Factory — called by RequestHireUseCase. State starts at REQUESTED; the
  // companion approval KV write transitions to AWAITING_APPROVAL.
  static create(input: {
    workspaceId: string;
    requester: RequesterIdentity;
    role: string;
    expertise?: readonly string[];
    approvalId: string;
    channelId?: string;
    messageId?: string;
    threadRootId?: string;
  }): HireRequest {
    const role = sanitizeRoleName(input.role);
    if (!role) {
      throw new Error('Role is required (non-empty after sanitization)');
    }
    if (!input.workspaceId) {
      throw new Error('workspaceId is required');
    }
    if (!input.requester?.userId || !input.requester?.displayName) {
      throw new Error('requester.userId and requester.displayName are required');
    }
    if (!input.approvalId) {
      throw new Error('approvalId is required');
    }
    const now = new Date();
    return new HireRequest({
      id: `h-${randomUUID()}`,
      workspaceId: input.workspaceId,
      requester: input.requester,
      role,
      expertise: Object.freeze([...(input.expertise ?? [])]),
      approvalId: input.approvalId,
      channelId: input.channelId,
      messageId: input.messageId,
      threadRootId: input.threadRootId,
      state: HireState.REQUESTED,
      createdAt: now,
      updatedAt: now,
    });
  }

  // Factory for rehydration from the repository.
  static restore(props: HireRequestProps): HireRequest {
    return new HireRequest({ ...props, expertise: Object.freeze([...props.expertise]) });
  }

  private transition(to: HireStateValue): void {
    if (!canTransition(this.props.state, to)) {
      throw new InvalidHireTransitionError(this.props.state, to);
    }
    this.props.state = to;
    this.props.updatedAt = new Date();
  }

  markAwaitingApproval(): void {
    this.transition(HireState.AWAITING_APPROVAL);
  }

  markApproved(approver: RequesterIdentity): void {
    // Structural fix for H8 — self-approval forbidden at the aggregate boundary,
    // not patched reactively elsewhere.
    if (approver.userId === this.props.requester.userId) {
      throw new SelfApprovalError(this.props.requester.userId);
    }
    this.transition(HireState.APPROVED);
    this.props.approver = approver;
    this.props.approvedAt = this.props.updatedAt;
  }

  markDenied(approver: RequesterIdentity, reason?: string): void {
    if (approver.userId === this.props.requester.userId) {
      throw new SelfApprovalError(this.props.requester.userId);
    }
    this.transition(HireState.DENIED);
    this.props.approver = approver;
    this.props.denyReason = reason;
    this.props.deniedAt = this.props.updatedAt;
  }

  markProvisioning(): void {
    this.transition(HireState.PROVISIONING);
    this.props.provisioningStartedAt = this.props.updatedAt;
  }

  markActive(agentId: string, runtimeSessionId: string): void {
    this.transition(HireState.ACTIVE);
    this.props.agentId = agentId;
    this.props.runtimeSessionId = runtimeSessionId;
    this.props.activeAt = this.props.updatedAt;
  }

  // Agent row was created but runtime-api returned 412 fleet-dormant — no
  // active LLM provider in this workspace. NOT terminal; StuckAgentReviver can
  // retry once a connector activates.
  markBlockedFleetDormant(agentId: string): void {
    this.transition(HireState.BLOCKED_FLEET_DORMANT);
    this.props.agentId = agentId;
    this.props.blockedAt = this.props.updatedAt;
  }

  markFailed(error: string): void {
    this.transition(HireState.FAILED);
    this.props.errorMessage = error;
    this.props.failedAt = this.props.updatedAt;
  }

  // Read accessors.
  get id(): string { return this.props.id; }
  get workspaceId(): string { return this.props.workspaceId; }
  get requester(): RequesterIdentity { return this.props.requester; }
  get role(): string { return this.props.role; }
  get expertise(): readonly string[] { return this.props.expertise; }
  get approvalId(): string { return this.props.approvalId; }
  get channelId(): string | undefined { return this.props.channelId; }
  get messageId(): string | undefined { return this.props.messageId; }
  get threadRootId(): string | undefined { return this.props.threadRootId; }
  get state(): HireStateValue { return this.props.state; }
  get approver(): RequesterIdentity | undefined { return this.props.approver; }
  get denyReason(): string | undefined { return this.props.denyReason; }
  get errorMessage(): string | undefined { return this.props.errorMessage; }
  get agentId(): string | undefined { return this.props.agentId; }
  get runtimeSessionId(): string | undefined { return this.props.runtimeSessionId; }
  get createdAt(): Date { return this.props.createdAt; }
  get updatedAt(): Date { return this.props.updatedAt; }
  get approvedAt(): Date | undefined { return this.props.approvedAt; }
  get deniedAt(): Date | undefined { return this.props.deniedAt; }
  get provisioningStartedAt(): Date | undefined { return this.props.provisioningStartedAt; }
  get blockedAt(): Date | undefined { return this.props.blockedAt; }
  get activeAt(): Date | undefined { return this.props.activeAt; }
  get failedAt(): Date | undefined { return this.props.failedAt; }

  // Snapshot for repository persistence + serialization.
  snapshot(): HireRequestProps {
    return { ...this.props, expertise: [...this.props.expertise] };
  }
}
