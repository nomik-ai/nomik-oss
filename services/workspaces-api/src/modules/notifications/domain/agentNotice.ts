// Agent/workflow → operator notice. The ONE place the `agent.notice` event is
// shaped, so the two producers (the workflow `notify` step + the agent
// `notify_operator` HTTP tool) emit byte-identical envelopes the engine ingests.
//
// class 'mention' is deliberate: a notice IS interrupt-worthy and the class set is
// LOCKED (WS-DECISIONS-LOG R6.27), so we REUSE 'mention' rather than mint a class.
// That routes the notice through the operator's per-class 'mention' delivery pref
// (inbox always; push/email per their setting; quiet hours respected, high breaks
// through) — exactly the fan-out every other operator-facing signal already uses.

import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@nomik/platform/events';

export type NoticePriority = 'low' | 'normal' | 'high';

export interface AgentNoticeInput {
  workspaceId: string;
  /** Who is raising the notice — an agent id, or 'system' for a workflow run. */
  actorId: string;
  /** 'agent' (a running agent) or 'system' (a workflow). Drives the envelope actor. */
  actorType?: 'agent' | 'system';
  /** The one-line message shown to the operator (already interpolated). */
  message: string;
  priority?: NoticePriority;
  /** In-app path to open from the notification (e.g. '/manage/connectors'). */
  deepLink?: string;
  /** Display name the notice is attributed to (e.g. the agent's name). */
  fromDisplayName?: string;
}

/** Build the canonical `agent.notice` event + dedupe ref + render payload.
 *  eventRef is a fresh uuid per call so every distinct notice lands (no false
 *  dedupe — the engine dedupes on (workspace, user, eventRef)). */
export function buildAgentNotice(input: AgentNoticeInput): {
  event: EventEnvelope;
  eventRef: string;
  payload: Record<string, unknown>;
} {
  const eventRef = `notice:${randomUUID()}`;
  const event: EventEnvelope = {
    type: 'agent.notice',
    class: 'mention',
    workspaceId: input.workspaceId,
    actor: { type: input.actorType ?? 'agent', id: input.actorId },
    needs_judgment: true,
    priority: input.priority ?? 'normal',
    emittedAt: new Date().toISOString(),
  };
  const payload: Record<string, unknown> = {
    eventId: eventRef,
    message: input.message,
    ...(input.fromDisplayName ? { fromDisplayName: input.fromDisplayName } : {}),
    ...(input.deepLink ? { deepLink: input.deepLink } : {}),
  };
  return { event, eventRef, payload };
}
