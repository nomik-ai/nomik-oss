import { dayLabel, isSameDay, shouldGroup } from '@/shared/lib/time'
import type { ChannelMessage, ChatMessage, SystemMessage } from '../types'

// Single discriminated item model for the timeline (decision D1): messages, day dividers,
// and channel-mutation system rows flow through one ordered array. Thread footers are rendered
// INSIDE MessageRow (nested within the message that owns them) rather than as a sibling row, so
// the message + its thread link form one hover/scroll/measurement unit.
//
// (Approvals are NOT a timeline row: the in-feed surfaces are the inline `card.approval` widget
// rendered by MessageRow + the composer's ApprovalDock + the workspace Approvals view.)
//
// System rows render as a centered faded one-liner via SystemRow.tsx (see
// docs/specs/AGENT-RUNTIME/CHANNEL-SYSTEM-MESSAGES.md). They DON'T fold into the group-head /
// follower runs of a neighbouring chat author — an interjecting system row always breaks grouping.
export type Row =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'message'; key: string; msg: ChatMessage; groupHead: boolean }
  | { kind: 'system'; key: string; msg: SystemMessage }

// An in-thread reply belongs in the thread panel, not the main channel — UNLESS it was broadcast
// (Slack reply_broadcast), which surfaces a "↳ replied in thread" reference in the channel.
export function isInThreadReply(m: ChatMessage): boolean {
  return !!m.threadRootId && m.threadRootId !== m.id && !m.broadcast
}

export function buildRows(messages: ChannelMessage[]): Row[] {
  // The timeline read-model is a SET keyed by message id: rendering the same id twice is never
  // correct (a virtualizer needs unique keys; a duplicate makes React drop/duplicate rows). Several
  // async writers feed the one query cache this reads — the live WS append, the optimistic-send
  // reconcile, history prepend, AND the full server-page replace (which bypasses mergeChatMessage's
  // own id-dedup) — so collapse by id here, last-wins (the freshest/most-reconciled copy). Optimistic
  // temps key by clientId and the committed copy by the server id, so this only ever folds TRUE
  // duplicates, never a temp/committed pair (that reconcile is mergeChatMessage's job).
  if (messages.length > 1) {
    const byId = new Map<string, ChannelMessage>()
    for (const m of messages) byId.set(m.id, m)
    if (byId.size !== messages.length) messages = [...byId.values()]
  }
  // One ordered queue of two item flavours. `seq` is the JetStream sequence (authoritative
  // total order when both sides have it; absent on optimistic/live rows) and `t` is the
  // wall-clock fallback. Host and agent-container clocks drift, so `timestamp` alone can't
  // order a human post against an agent reply (AGENT-TURN-AND-ORDERING.md §3).
  type Item =
    | { t: number; seq?: number; chat: ChatMessage }
    | { t: number; seq?: number; system: SystemMessage }

  const items: Item[] = [
    ...messages
      .filter((m): m is ChatMessage => m.kind !== 'system')
      .filter((m) => !isInThreadReply(m))
      .map((m): Item => ({ t: new Date(m.timestamp).getTime(), seq: m.seq, chat: m })),
    ...messages
      .filter((m): m is SystemMessage => m.kind === 'system')
      .map((m): Item => ({ t: new Date(m.timestamp).getTime(), seq: m.seq, system: m })),
  ]
  // Transitive total order. `seq` (the JetStream sequence) is the AUTHORITY for committed rows —
  // host and agent-container clocks drift, so `timestamp` alone can't order a human post against an
  // agent reply (AGENT-TURN-AND-ORDERING.md §3). But the old "seq if both present, else timestamp"
  // comparator was NON-TRANSITIVE: a committed pair compared by seq while each compared to a seq-less
  // neighbour (optimistic send, live pre-reconcile) by wall-clock — so it could assert
  // A<B, B<C, C<A, making the sort result depend on input order and reshuffle the feed as optimistic
  // rows reconciled into seq-bearing ones (a "glitches while writing" source). Fix: sort committed
  // rows by seq and stamp each a normalized time that's strictly monotonic with seq; seq-less rows
  // keep their wall-clock `t`; then order everything on that single numeric axis — transitive by
  // construction, and identical to the old behaviour when nothing carries a seq.
  const seqOf = (it: Item): number | undefined => ('seq' in it ? it.seq : undefined)
  const normT = new Map<Item, number>()
  let prev = -Infinity
  for (const it of items.filter((it) => seqOf(it) != null).sort((a, b) => (seqOf(a) as number) - (seqOf(b) as number))) {
    const nt = Math.max(it.t, prev + 1) // strictly increasing ⇒ committed order == seq order
    normT.set(it, nt)
    prev = nt
  }
  const sortT = (it: Item): number => normT.get(it) ?? it.t
  items.sort((x, y) => {
    const d = sortT(x) - sortT(y)
    if (d !== 0) return d
    // Equal normalized time → committed (seq) sorts before seq-less, then by seq.
    const xs = seqOf(x)
    const ys = seqOf(y)
    if (xs != null && ys != null) return xs - ys
    return (xs != null ? 0 : 1) - (ys != null ? 0 : 1)
  })

  const rows: Row[] = []
  let prevDay: Date | undefined
  let prevMsg: ChatMessage | undefined

  for (const it of items) {
    const d = new Date(it.t)
    if (!prevDay || !isSameDay(prevDay, d)) {
      rows.push({ kind: 'day', key: `day-${d.toDateString()}`, label: dayLabel(d) })
      prevDay = d
      prevMsg = undefined
    }
    if ('chat' in it) {
      const groupHead = !shouldGroup(prevMsg, it.chat)
      rows.push({ kind: 'message', key: it.chat.id, msg: it.chat, groupHead })
      // A message that owns a thread chip (rendered inside MessageRow when
      // threadSummary.replyCount > 0) visually separates the next author burst:
      // break author-grouping so the next message becomes a new group-head.
      prevMsg = it.chat.threadSummary && it.chat.threadSummary.replyCount > 0 ? undefined : it.chat
    } else {
      rows.push({ kind: 'system', key: it.system.id, msg: it.system })
      prevMsg = undefined // an interjecting system row breaks author grouping
    }
  }
  return rows
}
