import { useDeferredValue, useMemo, useRef } from 'react'
import { StickyList, type StickyListHandle } from '@/shared/components/StickyList'
import { shouldGroup } from '@/shared/lib/time'
import { MessageRow } from './MessageRow'
import { RepliesDivider } from './RepliesDivider'
import { NewMessagesDivider } from './NewMessagesDivider'
import { BudgetPausedRow, type ControlFn } from './BudgetPausedRow'
import { ReadingRow } from './ReadingRow'
import { buildPendingRows, committedMessageKey, hasStarted, liveRunIdsOf } from '../lib/pendingRows'
import { useUnreadMarker } from '../hooks/useUnreadMarker'
import { unreadCount } from '../lib/unreadMarker'
import type { TraceView } from './MessageTrace'
import type { AgentLimit, Turn } from '../hooks/useChannelTimeline'
import type { ChatMessage } from '../types'
import { getOperatorId } from '@/features/auth/operator'

// The thread body: root → "N replies" divider → grouped replies → trailing live/finished trace rows.
// Reuses the shared StickyList + MessageRow (like EventConsole) instead of overloading the
// channel-specific MessageList (whose buildRows intentionally hides in-thread replies).
// Threads carry chat-only by design (system rows can't be thread roots or replies).
type Item =
  | { t: 'root'; key: string; msg: ChatMessage }
  | { t: 'divider'; key: string; count: number }
  | { t: 'message'; key: string; msg: ChatMessage; groupHead: boolean; pendingTurn?: Turn }
  | { t: 'paused'; key: string; id: string; turn: Turn }
  // Aggregate "deciding" presence — thread followers that received the reply but haven't started
  // producing output yet (inverse of buildPendingRows' hasStarted gate). One faint line, not N rows.
  | { t: 'reading'; key: string; ids: string[] }
  // Slack-style "New messages" boundary — before the first reply unseen since last visit.
  | { t: 'unread'; key: string }

interface ThreadViewProps {
  // The parent channel id — stamped onto synthesized pending placeholders.
  channelId: string
  // The thread's marker scope (`<channel>:t:<root>`) for the unread divider.
  scopeKey: string
  // True once this thread's own data is in (not revalidating) — gates the divider landing + mark-read.
  messagesSettled?: boolean
  root: ChatMessage | null
  replies: ChatMessage[]
  bound: Map<string, Turn>
  pending: Map<string, Turn[]>
  live: Map<string, Turn>
  limits: Map<string, AgentLimit>
  liveTick?: number // bumps on EVERY activity event (incl. assistant_delta growth) — used by liveSig + per-row streamingTick
  structVersion?: number // bumps only on STRUCTURAL events (turn start/end / line / bound / scope_handoff / muted) — used by items memo so a 60Hz delta storm doesn't trigger O(N) rebuilds (R8)
  labelOf: (id: string) => string
  resolveMention: (token: string) => string | null
  resolveChannel: (token: string) => string | null
  onNavigateAgent: (id: string) => void
  onChannelClick: (id: string) => void
  onOpenAgentTrace?: (id: string) => void
  onCancelAgent?: (id: string) => void
  onControl?: ControlFn
  onReachStart?: () => void
  loadingOlder?: boolean
}

export function ThreadView(props: ThreadViewProps) {
  const { root, replies, bound, pending, live, limits } = props
  const listRef = useRef<StickyListHandle>(null)

  // Unread "New" divider — same snapshot marker as channels/DMs, scoped to this thread.
  const settled = props.messagesSettled ?? true
  const { firstUnreadId, anchorTime } = useUnreadMarker(props.scopeKey, replies, settled)
  const operatorId = getOperatorId()

  const items = useMemo<Item[]>(() => {
    void props.structVersion // R8 — structural-only signal (assistant_delta growth doesn't trigger items rebuild)
    const list: Item[] = []
    // While an agent's turn is live, its placeholder (keyed by runId) holds the slot and shows the
    // streaming state; skip the agent's committed reply until the turn ends, when the real message
    // (same runId key) swaps into the slot in place. committedMessageKey keys rendered messages by
    // runId-first (id fallback for a turn's 2nd+ reply, which shares the runId) to keep keys unique.
    const liveRunIds = liveRunIdsOf(live)
    const seenRunIds = new Set<string>()
    const skip = (m: ChatMessage) => !!m.runId && liveRunIds.has(m.runId)
    if (root && !skip(root)) list.push({ t: 'root', key: committedMessageKey(root, seenRunIds), msg: root })
    if (replies.length) list.push({ t: 'divider', key: 'divider', count: replies.length })
    let prev: ChatMessage | undefined
    for (const m of replies) {
      // Draw the "New" line before the frozen first-unread reply (before the placeholder skip).
      if (m.id === firstUnreadId) list.push({ t: 'unread', key: 'unread' })
      if (skip(m)) continue
      list.push({ t: 'message', key: committedMessageKey(m, seenRunIds), msg: m, groupHead: !shouldGroup(prev, m) })
      prev = m
    }
    for (const row of buildPendingRows(live, pending, props.channelId, seenRunIds)) {
      if (row.kind === 'paused') list.push({ t: 'paused', key: row.key, id: row.agentId, turn: row.turn })
      else list.push({ t: 'message', key: row.key, msg: row.msg, groupHead: true, pendingTurn: row.turn })
    }
    // Followers that received this reply but haven't started replying yet → one faint "reading…"
    // line (inverse of the hasStarted gate) instead of a row each; promotes as each agent starts.
    const reading = [...live.entries()].filter(([, t]) => !hasStarted(t)).map(([id]) => id)
    if (reading.length) list.push({ t: 'reading', key: 'reading', ids: reading })
    return list
    // live/pending Map refs are stable; props.structVersion is the structural-recompute signal.
    // liveTick deliberately omitted — pure delta growth flows via per-row streamingTick below.
  }, [root, replies, pending, live, props.structVersion, props.channelId, firstUnreadId])

  const liveSig = useMemo(() => {
    void props.liveTick // same explicit dep marker — see items memo above
    let n = 0
    for (const t of live.values()) n += t.lines.length
    for (const ts of pending.values()) for (const t of ts) n += t.lines.length
    return n
    // Same pattern — stable refs + props.liveTick signal.
  }, [live, pending, props.liveTick])

  // Land on the divider on open (StickyList resolves 'unread' in its own data) + the "N new" pill count.
  const unreadBelow = useMemo(() => unreadCount(replies, anchorTime, operatorId), [replies, anchorTime, operatorId])

  const renderItem = (_i: number, item: Item) => {
    switch (item.t) {
      case 'divider':
        return <RepliesDivider count={item.count} />
      case 'paused':
        return <BudgetPausedRow id={item.id} label={props.labelOf(item.id)} limit={limits.get(item.id)} onControl={props.onControl} />
      case 'reading':
        return <ReadingRow ids={item.ids} labelOf={props.labelOf} />
      case 'unread':
        return <NewMessagesDivider />
      case 'root':
      case 'message': {
        const pendingTurn = item.t === 'message' ? item.pendingTurn : undefined
        const trace = pendingTurn ? undefined : ((item.msg.trace as TraceView | undefined) ?? bound.get(item.msg.id))
        return (
          <MessageRow
            msg={item.msg}
            groupHead={item.t === 'root' ? true : item.groupHead}
            trace={trace}
            pendingTurn={pendingTurn}
            pendingLimit={pendingTurn ? limits.get(item.msg.from) : undefined}
            streamingTick={pendingTurn?.streaming ? props.liveTick : undefined}
            onCancelAgent={props.onCancelAgent}
            labelOf={props.labelOf}
            resolveMention={props.resolveMention}
            resolveChannel={props.resolveChannel}
            onNavigateAgent={props.onNavigateAgent}
            onChannelClick={props.onChannelClick}
            onOpenAgentTrace={props.onOpenAgentTrace}
          />
        )
      }
    }
  }

  // React 19 — defer the items list under load (same rationale as
  // MessageList): if the operator is typing in the thread composer during a
  // streaming burst, the typing stays snappy and the message list catches
  // up a frame later.
  const deferredItems = useDeferredValue(items)

  return (
    <StickyList
      ref={listRef}
      data={deferredItems}
      itemContent={renderItem}
      computeItemKey={(_i, item) => item.key}
      growthSignature={liveSig}
      onReachStart={props.onReachStart}
      loadingOlder={props.loadingOlder}
      pillCount={unreadBelow}
      landingKey={firstUnreadId ? 'unread' : undefined}
      landingReady={settled}
    />
  )
}
