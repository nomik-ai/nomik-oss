import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Lock } from 'lucide-react'
import { Icon } from '@nomik/ui'
import { sliceGraphemes } from '@nomik/text'
import { StickyList, type StickyListHandle } from '@/shared/components/StickyList'
import { buildRows } from '../lib/messageGroups'
import { buildPendingRows, committedMessageKey, hasStarted, liveRunIdsOf } from '../lib/pendingRows'
import { MessageRow } from './MessageRow'
import { DateDivider } from './DateDivider'
import { ReadingRow } from './ReadingRow'
import { NewMessagesDivider } from './NewMessagesDivider'
import { SystemRow } from './SystemRow'
import { BudgetPausedRow, type ControlFn } from './BudgetPausedRow'
import type { TraceView } from './MessageTrace'
import type { AgentLimit, Turn } from '../hooks/useChannelTimeline'
import { useUnreadMarker } from '../hooks/useUnreadMarker'
import { unreadCount } from '../lib/unreadMarker'
import { type ChannelMessage, type ChatMessage, type SystemMessage } from '../types'
import { isScopedHidden } from '../lib/messageAudience'
import { getOperatorId } from '@/features/auth/operator'

// One flat item stream (decision D1): day dividers, chat messages, channel-mutation system rows,
// then trailing finished/live trace rows — rendered by the shared <StickyList>. Thread footers
// are nested INSIDE MessageRow (rendered by the message that owns them), so the message + its
// thread chip form one hover/scroll/measurement unit. (Approvals are not timeline rows — the
// in-feed surface is the inline card.approval widget on MessageRow, plus the composer ApprovalDock.)
const SCOPED_EXPLAINER_SEEN_KEY = 'nomik-scoped-placeholder-seen'

type ListItem =
  | { t: 'day'; key: string; label: string }
  // A real chat message, OR an in-flight/thought-only placeholder when `pendingTurn` is set.
  // Placeholders route through MessageRow so their header is identical to the reply they become.
  | { t: 'message'; key: string; msg: ChatMessage; groupHead: boolean; pendingTurn?: Turn; traceOwner?: boolean }
  | { t: 'system'; key: string; msg: SystemMessage }
  | { t: 'paused'; key: string; id: string; turn: Turn }
  // Aggregate "deciding" presence — agents that received the message but haven't started producing
  // output yet (the inverse of buildPendingRows' hasStarted gate). One faint line, not N spinners.
  | { t: 'reading'; key: string; ids: string[] }
  // Slack-style "New messages" boundary — rendered before the first message unseen since last visit.
  | { t: 'unread'; key: string }
  // next-UX P1 (scoped messages, gaps/03 §UI) — density collapse: 3+ CONSECUTIVE placeholders the
  // viewer can't see fold into one meta-row ("🔒 N private messages") so a private back-and-forth
  // doesn't wallpaper the channel. 1–2 stay as individual rows (honest context, low noise).
  | { t: 'scopedRun'; key: string; count: number }
  // One-time first-encounter explainer — rendered after the FIRST scoped placeholder this operator
  // has ever seen, then never again (localStorage). Coherence comes from explaining the placeholder,
  // not from hiding it (the X-Circles lesson).
  | { t: 'scopedExplainer'; key: string }

interface MessageListProps {
  // Persisted scroll-position key — ChannelView passes 'channel:<id>' so a
  // refresh / channel re-visit lands where the user left off.
  storageKey?: string
  // The channel these messages belong to — stamped onto synthesized pending placeholders.
  channelId: string
  // P5 — a private (#leadership) channel: every row is member-scoped, so MessageRow suppresses the
  // per-message lock chrome (the channel header's 🔒 conveys it once).
  isPrivateChannel?: boolean
  messages: ChannelMessage[]
  bound: Map<string, Turn>
  pending: Map<string, Turn[]>
  live: Map<string, Turn>
  limits: Map<string, AgentLimit>
  liveTick?: number // bumps on EVERY activity event (incl. assistant_delta growth) — used by liveSig + per-row streamingTick prop
  structVersion?: number // bumps only on STRUCTURAL events (turn start/end, line add, bound, scope_handoff, muted) — used by items memo so a 60Hz delta storm doesn't trigger O(N) rebuilds
  // True once THIS channel's own freshly-fetched messages are in (not react-query's keepPreviousData
  // placeholder or a still-revalidating stale page). Gates the unread divider's landing + mark-read
  // so neither fires on the wrong data. Undefined behaves as "settled" for non-chat callers.
  messagesSettled?: boolean
  focusMessageId?: string
  labelOf: (id: string) => string
  resolveMention: (token: string) => string | null
  resolveChannel: (token: string) => string | null
  onNavigateAgent: (id: string) => void
  onChannelClick: (id: string) => void
  onOpenAgentTrace?: (id: string) => void
  onOpenMessage?: (id: string) => void
  onCancelAgent: (id: string) => void
  onControl?: ControlFn
  onReachStart?: () => void
  loadingOlder?: boolean
  // Threading: open a thread (footer/ref), start one (hover action), and highlight the open root.
  onOpenThread?: (rootId: string) => void
  onReplyInThread?: (id: string) => void
  onOpenWidget?: (messageId: string) => void
  activeThreadRootId?: string
  // Slack-style: click an author avatar → open that agent's profile.
  onOpenProfile?: (id: string) => void
  // Bottom padding reserved so the latest message clears the composer that
  // floats over the transcript (measured + passed by ChannelView).
  bottomInset?: number
  // MESSAGE-CORRECTION-SPEC — per-message hover "Correct" action → drives the composer (via the
  // ref ChannelView holds) into correction mode. Only own, non-pending messages get the affordance.
  onCorrect?: (id: string, content: string) => void
}

export function MessageList(props: MessageListProps) {
  const { messages, bound, pending, live, limits, focusMessageId, channelId } = props
  const listRef = useRef<StickyListHandle>(null)
  // The id of the operator's most recent own message we've already accounted for. `undefined` means
  // "not baselined for this channel yet" — the first settled view SEEDS it (without scrolling) so an
  // existing trailing own message isn't mistaken for a fresh send. Only a NEWER own id (an actual send
  // during the visit) triggers scroll-to-bottom. Without this the initial scroll fought the unread
  // divider landing on entry — most visible in DMs, where you usually sent the last message (the "go
  // to bottom pill flashes then the list yanks down" glitch).
  const lastOwnSendRef = useRef<string | null | undefined>(undefined)

  // Re-baseline on channel switch (the parent dropped its `key={channel.id}` remount, audit R3).
  useEffect(() => {
    lastOwnSendRef.current = undefined
  }, [channelId])

  // MESSAGE-CORRECTION-SPEC — pure render-time derivations over the loaded array (no mutation, no
  // live-patch; a correction is a normal appended message). `correctedIds` = ids some loaded message
  // points at via `correctsId` → drives the "✎ corrected" chip on the original. `correctsPreviewById`
  // resolves a correction's target snippet for its "↳ Correction to …" header (absent when the target
  // scrolled out of the loaded window → the row shows a generic "↳ Correction" instead).
  const { correctedIds, correctsPreviewById } = useMemo(() => {
    const corrected = new Set<string>()
    const preview = new Map<string, string>()
    for (const m of messages) {
      if (m.kind === 'system') continue
      preview.set(m.id, sliceGraphemes(m.content.replace(/\s+/g, ' ').trim(), 80))
      if (m.correctsId) corrected.add(m.correctsId)
    }
    return { correctedIds: corrected, correctsPreviewById: preview }
  }, [messages])

  // Slack-style "New messages" boundary: the hook SNAPSHOTS the first-unread id on this channel's
  // settled page and FREEZES it for the visit (it never moves or clears mid-visit). `anchorTime` is
  // the frozen last-read time, used for the "N new" pill count. See useUnreadMarker for the rationale.
  const settled = props.messagesSettled ?? true
  const { firstUnreadId, anchorTime } = useUnreadMarker(channelId, messages, settled)
  const operatorId = getOperatorId()

  // next-UX P1 (scoped messages) — "shown once, ever": snapshot the not-yet-seen flag at mount;
  // the effect below persists it AFTER the explainer actually rendered. A second mount (channel
  // switch, reload) reads the persisted flag and never shows it again.
  const [withScopedExplainer] = useState(() => {
    try { return typeof localStorage !== 'undefined' && !localStorage.getItem(SCOPED_EXPLAINER_SEEN_KEY) } catch { return false }
  })

  // buildRows does filters + an O(N log N) sort over the whole loaded window. Key it ONLY on the
  // durable input (messages) so a structVersion bump — which fires several times per turn
  // (start/end, each trace line, each bind) — does NOT re-sort the entire history. The cheap
  // live/pending placeholder assembly in `items` below is what runs on those structural ticks.
  const rows = useMemo(() => buildRows(messages), [messages])

  const items = useMemo<ListItem[]>(() => {
    void props.structVersion // R8 — structural signal: assemble placeholders only on turn start/end / line / scope_handoff / muted / bind, NOT on assistant_delta growth (would re-run at 60Hz during streaming)
    // While an agent's turn is live, its in-flight placeholder (keyed by runId) holds the slot and
    // shows the streaming "working…" state — so we skip the agent's committed reply until the turn
    // ends, when the placeholder drops and the real message (same runId key) takes the slot in
    // place. `committedMessageKey` keys the rendered messages by runId-first so that swap is in
    // place, falling back to id for a turn's 2nd+ reply (which shares the runId) to keep keys unique.
    const liveRunIds = liveRunIdsOf(live)
    const seenRunIds = new Set<string>()
    const list: ListItem[] = []
    // Density collapse (gaps/03): buffer CONSECUTIVE scoped-hidden rows; any other push flushes —
    // 3+ fold into one "🔒 N private messages" meta-row, 1–2 pass through as individual rows.
    // firstScopedAt remembers where the first placeholder (single or run) landed so the one-time
    // explainer can attach right after it.
    let runBuf: Array<Extract<ListItem, { t: 'message' }>> = []
    let firstScopedAt = -1
    const flushRun = () => {
      if (runBuf.length === 0) return
      if (firstScopedAt === -1) firstScopedAt = list.length
      if (runBuf.length >= 3) list.push({ t: 'scopedRun', key: `scoped-run-${runBuf[0].msg.id}`, count: runBuf.length })
      else list.push(...runBuf)
      runBuf = []
    }
    for (const r of rows) {
      switch (r.kind) {
        case 'day': flushRun(); list.push({ t: 'day', key: r.key, label: r.label }); break
        case 'system': flushRun(); list.push({ t: 'system', key: r.key, msg: r.msg }); break
        case 'message': {
          // Draw the "New" line before the frozen first-unread message (before the placeholder skip,
          // so it shows even if that message is mid-swap).
          if (r.msg.id === firstUnreadId) { flushRun(); list.push({ t: 'unread', key: 'unread' }) }
          if (r.msg.runId && liveRunIds.has(r.msg.runId)) break // represented by the live placeholder
          // A turn's trace ("thought · N tools · cost") describes the whole turn — render it ONCE,
          // on the run's primary message. committedMessageKey keys that primary message by runId and
          // falls back to the message's own id for a turn's 2nd+ reply, so key===runId marks the trace
          // owner. A multi-message turn (e.g. an approval card AND the prose reply, both server-stamped
          // with the run's trace) would otherwise render the same chip twice; suppressing it on the
          // non-owners (below) collapses it to one.
          const key = committedMessageKey(r.msg, seenRunIds)
          const item: Extract<ListItem, { t: 'message' }> = { t: 'message', key, msg: r.msg, groupHead: r.groupHead, traceOwner: !r.msg.runId || key === r.msg.runId }
          if (isScopedHidden(operatorId, r.msg)) runBuf.push(item)
          else { flushRun(); list.push(item) }
          break
        }
      }
    }
    flushRun()
    // First-encounter explainer — once ever (the localStorage read is snapshotted into state at
    // mount; the effect below marks it seen after it actually renders).
    if (withScopedExplainer && firstScopedAt !== -1) {
      list.splice(firstScopedAt + 1, 0, { t: 'scopedExplainer', key: 'scoped-explainer' })
    }
    for (const row of buildPendingRows(live, pending, channelId, seenRunIds)) {
      if (row.kind === 'paused') list.push({ t: 'paused', key: row.key, id: row.agentId, turn: row.turn })
      else list.push({ t: 'message', key: row.key, msg: row.msg, groupHead: true, pendingTurn: row.turn })
    }
    // Agents that received this message but haven't started replying yet → one faint "reading…" line
    // (the inverse of the hasStarted gate buildPendingRows applies) instead of a spinner row each. It
    // promotes to a full row as each agent starts, and clears when the last decider resolves.
    const reading = [...live.entries()].filter(([, t]) => !hasStarted(t)).map(([id]) => id)
    if (reading.length) list.push({ t: 'reading', key: 'reading', ids: reading })
    return list
    // live/pending Map refs are stable (mutated in place by useChannelTimeline);
    // structVersion is the structural recompute signal. Listing the Maps in deps
    // is harmless — their identity never changes — and lets React Compiler
    // optimize this whole component. liveTick deliberately omitted: streaming-row
    // updates flow via the per-row `streamingTick` prop in renderItem below.
    // `rows` (not messages/approvals) so this only re-assembles when the durable
    // list actually changed — buildRows itself is memoized above.
  }, [rows, pending, live, props.structVersion, channelId, firstUnreadId, operatorId, withScopedExplainer])

  // Persist "explainer seen" only once it has actually been on screen.
  useEffect(() => {
    if (!withScopedExplainer) return
    if (!items.some((i) => i.t === 'scopedExplainer')) return
    try { localStorage.setItem(SCOPED_EXPLAINER_SEEN_KEY, '1') } catch { /* private-mode etc. — show again next time */ }
  }, [items, withScopedExplainer])

  // Changes when a live/pending trace row grows in place (lines added) without a new item.
  const liveSig = useMemo(() => {
    void props.liveTick // same explicit dep marker — see items memo above
    let n = 0
    // Include streamedText length (D-RFS-1) so the virtualizer re-measures + auto-sticks as the reply
    // types out, not only when a new trace line lands.
    for (const t of live.values()) n += t.lines.length + (t.streamedText?.length ?? 0)
    for (const ts of pending.values()) for (const t of ts) n += t.lines.length + (t.streamedText?.length ?? 0)
    return n
    // Same pattern — Maps are stable refs, props.liveTick is the real signal.
  }, [live, pending, props.liveTick])

  // React 19 — defer the heavy items render under load. During a streaming
  // burst (assistant_delta events fire at ~60fps with A5's RAF coalescing),
  // the items memo recomputes per frame. `useDeferredValue` tells React: if
  // there's higher-priority work (e.g. the operator is typing in the
  // composer), it's OK to render an older `items` snapshot for a frame
  // instead of blocking the input. Visually: composer typing stays snappy;
  // the message list catches up within a frame or two.
  const deferredItems = useDeferredValue(items)
  // focusIndex still keys off the LIVE items so a deep-link scroll fires
  // immediately on the up-to-date list, not the deferred snapshot.
  const focusIndex = useMemo(
    () => (focusMessageId ? items.findIndex((i) => i.t === 'message' && i.msg.id === focusMessageId) : -1),
    [items, focusMessageId]
  )
  // Land on the "New messages" divider on open (StickyList resolves the 'unread' row in its own data),
  // and count unread-below for the "N new" jump pill.
  const unreadBelow = useMemo(() => unreadCount(messages, anchorTime, operatorId), [messages, anchorTime, operatorId])

  // The operator's own send jumps to the latest, even if scrolled up — but NOT on initial entry (an
  // existing trailing own message is baselined, not scrolled to), so it never fights the unread-divider
  // landing. Only a newer own id, appearing during the visit, scrolls.
  useEffect(() => {
    if (focusMessageId) return
    let lastOwn: ChatMessage | undefined
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.kind === 'system') continue // system rows aren't authored — skip
      if (m.from === getOperatorId()) { lastOwn = m; break }
    }
    if (lastOwnSendRef.current === undefined) {
      // First settled view of this channel → baseline only (the divider landing owns the initial
      // position). Wait for settled data so we don't baseline off a keepPreviousData placeholder.
      if (settled) lastOwnSendRef.current = lastOwn?.id ?? null
      return
    }
    if (lastOwn && lastOwn.id !== lastOwnSendRef.current) {
      lastOwnSendRef.current = lastOwn.id
      requestAnimationFrame(() => listRef.current?.scrollToBottom())
    }
  }, [messages, focusMessageId, settled])

  // Per-type height estimates for rows the virtualizer hasn't measured yet. New rows otherwise
  // enter at StickyList's flat 96px default and correct ~70px DOWN one frame later — while pinned,
  // every such shrink clamps scrollTop (an upward yank), which is most visible during a multi-stage
  // turn where small rows (reading…/thinking…/system) appear at the tail several times per reply.
  // Values are eyeballed against real rendered heights; they only need to be close, not exact.
  const estimateItem = (item: ListItem) => {
    switch (item.t) {
      case 'day': case 'unread': return 33
      case 'system': case 'reading': return 28
      case 'scopedRun': case 'scopedExplainer': return 36
      case 'paused': return 64
      case 'message':
        // A fresh placeholder is a header + one spinner/status line; committed/streaming rows
        // carry real content (the default-size head estimate keeps the initial bottom-landing
        // math close for history pages, where most rows are group heads with a body).
        if (item.pendingTurn && !item.pendingTurn.streamedText) return 52
        return item.groupHead ? 96 : 44
    }
  }

  const renderItem = (_index: number, item: ListItem) => {
    switch (item.t) {
      case 'day':
        return <DateDivider label={item.label} />
      case 'system':
        return <SystemRow msg={item.msg} labelOf={props.labelOf} />
      case 'paused':
        return <BudgetPausedRow id={item.id} label={props.labelOf(item.id)} limit={limits.get(item.id)} onControl={props.onControl} />
      case 'reading':
        return <ReadingRow ids={item.ids} labelOf={props.labelOf} />
      case 'unread':
        return <NewMessagesDivider />
      case 'scopedRun':
        // The collapsed form of MessageRow's single "Private message" placeholder — same voice,
        // no avatar/header (it stands for several authors' rows at once).
        return (
          <div className="px-[17px] py-1.5">
            <span className="inline-flex items-center gap-1.5 text-base italic text-muted-foreground" aria-label={`${item.count} private messages you don't have access to`}>
              <Icon icon={Lock} size="xs" /> {item.count} private messages
            </span>
          </div>
        )
      case 'scopedExplainer':
        return (
          <div className="px-[17px] py-1">
            <span className="text-code-xs text-muted-foreground">
              Some messages are scoped to specific people — you’ll see a placeholder like the one
              above when a message isn’t for you. Nothing about its content or audience is shared.
            </span>
          </div>
        )
      case 'message': {
        // The gateway snapshots the turn MID-send (before turn_result fires), so an embedded
        // msg.trace usually has lines/tools but no costUsd. The local activity WS catches
        // turn_result later and stamps cost onto the matching local Turn (runId-bound by
        // useChannelTimeline.tryBind). Prefer the embedded trace for lines/tools (no flicker on
        // reload), but backfill cost from the local Turn when the embedded one lacks it.
        // Only the run's primary message carries the turn trace (traceOwner); a 2nd+ message of the
        // same run renders none, so the "thought · N tools" chip never doubles up (e.g. card + reply).
        const isTraceOwner = item.traceOwner !== false
        const embedded = (isTraceOwner ? item.msg.trace : undefined) as TraceView | undefined
        const local = isTraceOwner ? bound.get(item.msg.id) : undefined
        const trace: TraceView | undefined = embedded
          ? (embedded.costUsd === undefined && local?.costUsd
              ? { ...embedded, costUsd: local.costUsd }
              : embedded)
          : local
        // R8 — `streamingTick` flows ONLY to rows with an active streaming pending turn.
        // Rows without pendingTurn (or with a done one) get undefined → primitive
        // unchanged across renders → MessageRow's default memo skips. The streaming
        // row sees a new number every RAF → re-renders → PendingBody reads the fresh
        // `pendingTurn.streamedText` off the in-place-mutated Turn. This is the
        // surgical "only the typing bubble re-renders" wire — no items rebuild, no
        // fan-out re-render of every visible row.
        return (
          <MessageRow
            msg={item.msg}
            groupHead={item.groupHead}
            trace={trace}
            pendingTurn={item.pendingTurn}
            pendingLimit={item.pendingTurn ? limits.get(item.msg.from) : undefined}
            streamingTick={item.pendingTurn?.streaming ? props.liveTick : undefined}
            onCancelAgent={props.onCancelAgent}
            focused={focusMessageId === item.msg.id}
            active={props.activeThreadRootId === item.msg.id}
            labelOf={props.labelOf}
            resolveMention={props.resolveMention}
            resolveChannel={props.resolveChannel}
            onNavigateAgent={props.onNavigateAgent}
            onChannelClick={props.onChannelClick}
            onOpenAgentTrace={props.onOpenAgentTrace}
            onOpenMessage={props.onOpenMessage}
            onReplyInThread={props.onReplyInThread}
            onOpenThread={props.onOpenThread}
            onOpenWidget={props.onOpenWidget}
            onOpenProfile={props.onOpenProfile}
            isCorrected={correctedIds.has(item.msg.id)}
            correctsPreview={item.msg.correctsId ? correctsPreviewById.get(item.msg.correctsId) : undefined}
            onCorrect={props.onCorrect}
            isPrivateChannel={props.isPrivateChannel}
          />
        )
      }
    }
  }

  return (
    <div role="log" aria-live="polite" aria-atomic="false" aria-label="Channel messages" className="flex-1 min-h-0 flex flex-col">
      <StickyList
        ref={listRef}
        data={deferredItems}
        itemContent={renderItem}
        computeItemKey={(_i, item) => item.key}
        estimateItemSize={estimateItem}
        growthSignature={liveSig}
        focusIndex={focusIndex}
        onReachStart={props.onReachStart}
        loadingOlder={props.loadingOlder}
        storageKey={props.storageKey}
        // Clears didInit/stick/last-top/last-height/prev-first-key when the
        // channel changes, so a channel switch lands at the saved scroll
        // position (or the bottom) like a fresh mount would.
        resetKey={channelId}
        bottomInset={props.bottomInset}
        pillCount={unreadBelow}
        landingKey={firstUnreadId ? 'unread' : undefined}
        landingReady={settled}
      />
    </div>
  )
}
