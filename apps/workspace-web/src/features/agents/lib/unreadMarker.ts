import type { ChannelMessage } from '../types'
import { isInThreadReply } from './messageGroups'
import { canViewMessage } from './messageAudience'

// Pure helpers behind the Slack-style "New messages" divider. The boundary is by TIMESTAMP, not
// `seq`: every message carries a timestamp (including a live, just-streamed reply), whereas `seq` is
// stamped only on history reads — so a seq-based boundary misses live arrivals until the next
// refetch. The feed's ORDER still uses seq (buildRows); only the unread boundary uses time.
//
// `anchorTime` is the viewer's last-read message time for the channel: it tracks the newest message
// while they're pinned to the bottom, and freezes when they scroll up. A message is "unread" when it
// arrived after that — and the divider is drawn before the first such message, in render order.

const timeOf = (m: ChannelMessage) => Date.parse(m.timestamp)

// The newest channel-visible message time loaded — the read high-water mark while pinned to bottom.
export function latestSeenTime(messages: ChannelMessage[]): number | undefined {
  let max: number | undefined
  for (const m of messages) {
    if (m.kind === 'system' || isInThreadReply(m)) continue
    const t = timeOf(m)
    if (!Number.isNaN(t) && (max === undefined || t > max)) max = t
  }
  return max
}

// Did this message arrive since the viewer's last-read time, from someone other than the viewer? Own
// messages never form the "New" boundary (you wrote them); system rows and in-thread replies aren't
// channel-visible. This is the per-row predicate the divider + the pill count are built from.
export function isUnread(m: ChannelMessage, anchorTime: number | undefined, operatorId: string): boolean {
  if (anchorTime === undefined || m.kind === 'system' || isInThreadReply(m) || m.from === operatorId) return false
  // next-UX P1 (S7) — a scoped message the viewer can't see arrives as a redacted placeholder;
  // it must never form the "New" boundary or inflate the pill. You can't have unread what you
  // can't read. (canViewMessage returns true for every channel-wide / pre-spec row.)
  if (!canViewMessage(operatorId, m)) return false
  const t = timeOf(m)
  return !Number.isNaN(t) && t > anchorTime
}

// How many messages are unread (drives the "N new" pill).
export function unreadCount(messages: ChannelMessage[], anchorTime: number | undefined, operatorId: string): number {
  let n = 0
  for (const m of messages) if (isUnread(m, anchorTime, operatorId)) n++
  return n
}

// The id of the EARLIEST unread message — the boundary the "New" divider renders before. Snapshotted
// once on the channel's settled data and frozen for the visit (Slack model), so the line never moves
// or clears mid-visit. Earliest-by-time matches render order closely enough for the boundary.
export function firstUnreadIdAt(messages: ChannelMessage[], anchorTime: number | undefined, operatorId: string): string | null {
  let id: string | null = null
  let min = Infinity
  for (const m of messages) {
    if (!isUnread(m, anchorTime, operatorId)) continue
    const t = Date.parse(m.timestamp)
    if (t < min) { min = t; id = m.id }
  }
  return id
}
