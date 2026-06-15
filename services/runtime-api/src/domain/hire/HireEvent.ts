// DOMAIN LAYER — HireEvent envelope.
//
// Published on `t.<wsId>.hire.<id>.<state>` by the application layer after a
// successful repository save. Subscribers replace what used to be prompt-
// engineered control flow:
//   - workspace-web HireStatusCard re-renders on every state event
//   - HireBlockedHandler (PR4) emits a card.connect to the originating channel
//     when state=BLOCKED_FLEET_DORMANT
//   - StuckAgentReviver (PR3) re-fires PROVISIONING when a connector activates
//
// Envelope is deliberately wide — subscribers can pick what they need without
// a follow-up read against PG.

import { HireRequest } from './HireRequest';
import { HireStateValue } from './HireState';

export interface HireEvent {
  readonly schema: 'nomik.hire.event.v1';
  readonly hireId: string;
  readonly workspaceId: string;
  readonly state: HireStateValue;
  readonly role: string;
  readonly requesterUserId: string;
  readonly requesterDisplayName: string;
  readonly approvalId: string;
  readonly channelId?: string;
  readonly messageId?: string;
  readonly threadRootId?: string;
  readonly approverUserId?: string;
  readonly approverDisplayName?: string;
  readonly denyReason?: string;
  readonly errorMessage?: string;
  readonly agentId?: string;
  readonly runtimeSessionId?: string;
  readonly emittedAt: string; // ISO timestamp of the state transition
}

export function buildHireEvent(hire: HireRequest): HireEvent {
  return {
    schema: 'nomik.hire.event.v1',
    hireId: hire.id,
    workspaceId: hire.workspaceId,
    state: hire.state,
    role: hire.role,
    requesterUserId: hire.requester.userId,
    requesterDisplayName: hire.requester.displayName,
    approvalId: hire.approvalId,
    channelId: hire.channelId,
    messageId: hire.messageId,
    threadRootId: hire.threadRootId,
    approverUserId: hire.approver?.userId,
    approverDisplayName: hire.approver?.displayName,
    denyReason: hire.denyReason,
    errorMessage: hire.errorMessage,
    agentId: hire.agentId,
    runtimeSessionId: hire.runtimeSessionId,
    emittedAt: hire.updatedAt.toISOString(),
  };
}

export function hireEventSubject(workspaceId: string, hireId: string, state: HireStateValue): string {
  return `t.${workspaceId}.hire.${hireId}.${state}`;
}
