// 🔵 DOMAIN LAYER — Channel-state diff → SystemMessage[].
//
// One pure function answers "what system rows describe this state change?":
//   diffChannel(null, channel, actor)  → [channel_created]
//   diffChannel(prev, next, actor)     → [title_changed?, policy_changed?, member_added/removed/…?]
//   diffChannel(channel, null, actor)  → [archived]
//
// The publish side lives in `ChannelService.{createGroup,updateChannel,deleteChannel}`. No NATS,
// no IO here — call the helper, fan the result into `publishSystem`.
//
// Spec: docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md §2.
//
// Rules:
//  - Multi-add / multi-remove in one mutation → ONE row with `targetIds: [...]`. Don't fan out.
//  - Sole-added member === actor → `member_joined` (mirrors channelctl `join_channel`); same for `member_left`.
//  - Empty diff (e.g. set_policy with no real change) → `[]`. No empty rows.
//  - GLOBAL channel member-delta is silent (members live on the live-agents roster, not on the
//    Channel record). Title/policy changes still emit.

import { v4 as uuidv4 } from 'uuid';
import type {
  Channel,
  ChannelPolicy,
  SystemDetail,
  SystemEvent,
  SystemMessage,
} from './Channel';
import { GLOBAL_CHANNEL_ID } from './Channel';

function memberIds(ch: Channel): Set<string> {
  return new Set(ch.members.map((m) => m.id));
}

// Type-level exhaustiveness on ChannelPolicy: the `Record<keyof ChannelPolicy, boolean>` annotation
// makes the initializer incomplete (= TS error) when a new field is added to ChannelPolicy without
// being compared here. Forces this comparator to stay in lockstep with the interface — no silent
// drift like the `mentionPolicy` field that was added in MENTIONS-PROTOCOL and would have been
// missed by an ad-hoc `&&` chain.
function policiesEqual(a: ChannelPolicy, b: ChannelPolicy): boolean {
  const diff: Record<keyof ChannelPolicy, boolean> = {
    trigger: a.trigger !== b.trigger,
    maxFanout: a.maxFanout !== b.maxFanout,
    allowAgentCascade: a.allowAgentCascade !== b.allowAgentCascade,
    responder: a.responder !== b.responder,
    wakeOnMention: a.wakeOnMention !== b.wakeOnMention,
    mentionPolicy: a.mentionPolicy !== b.mentionPolicy,
  };
  return !Object.values(diff).some(Boolean);
}

function row(
  channelId: string,
  event: SystemEvent,
  actorId: string,
  extras: { targetIds?: string[]; detail?: SystemDetail } = {},
): SystemMessage {
  const hasTargets = extras.targetIds && extras.targetIds.length > 0;
  return {
    kind: 'system',
    // Plain uuid — same id convention as chat messages on the channel stream. The `kind: 'system'`
    // discriminator is the only positive identifier; matches NatsAgentMessagingGateway.emitSystemMessage.
    id: uuidv4(),
    channelId,
    timestamp: new Date().toISOString(),
    event,
    actorId,
    ...(hasTargets ? { targetIds: extras.targetIds } : {}),
    ...(extras.detail ? { detail: extras.detail } : {}),
  };
}

export function diffChannel(
  prev: Channel | null,
  next: Channel | null,
  actorId: string,
): SystemMessage[] {
  // Creation — single row carrying the founding member list (actor excluded; actor's own
  // membership is implied by `actorId`). No follow-on member_added rows; one create row only.
  if (!prev && next) {
    const targets = next.members.map((m) => m.id).filter((id) => id !== actorId);
    return [
      row(next.id, 'channel_created', actorId, {
        targetIds: targets.length > 0 ? targets : undefined,
        detail: { title: next.title },
      }),
    ];
  }

  // Archive — single row; emitted by the caller BEFORE the channel record is removed from the
  // index so it stays in the stream for forensic readability.
  if (prev && !next) {
    return [row(prev.id, 'archived', actorId, { detail: { archived: true } })];
  }

  if (!prev || !next) return [];

  // Update — emit one row per dimension that actually changed.
  const out: SystemMessage[] = [];
  const isGlobal = next.id === GLOBAL_CHANNEL_ID;

  if (next.title.trim() !== prev.title.trim()) {
    out.push(row(next.id, 'title_changed', actorId, { detail: { title: next.title } }));
  }

  if (!policiesEqual(prev.policy, next.policy)) {
    out.push(row(next.id, 'policy_changed', actorId, { detail: { policy: next.policy } }));
  }

  if (!isGlobal) {
    const prevIds = memberIds(prev);
    const nextIds = memberIds(next);
    const added = [...nextIds].filter((id) => !prevIds.has(id));
    const removed = [...prevIds].filter((id) => !nextIds.has(id));

    if (added.length > 0) {
      const selfJoin = added.length === 1 && added[0] === actorId;
      out.push(
        selfJoin
          ? row(next.id, 'member_joined', actorId)
          : row(next.id, 'member_added', actorId, { targetIds: added }),
      );
    }
    if (removed.length > 0) {
      const selfLeave = removed.length === 1 && removed[0] === actorId;
      out.push(
        selfLeave
          ? row(next.id, 'member_left', actorId)
          : row(next.id, 'member_removed', actorId, { targetIds: removed }),
      );
    }
  }

  return out;
}
