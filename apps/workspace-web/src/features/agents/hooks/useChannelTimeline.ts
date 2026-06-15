import { useEffect, useReducer, useRef } from 'react'
import { wsUrl } from '@/shared/lib/ws'
import { isMessagingTool, recordSkill, resultLine, skillRefFromTool, titleizeSkill, toolLine } from '../lib/humanizeTool'
import { hasStarted } from '../lib/pendingRows'
import { StreamPacer } from '../lib/paceStream'
import { type ActivityEvent, type ChannelMessage, type SkillRef } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { log } from '@/shared/lib/logger'

// Quiet shutdown — closing a still-handshaking WS warns; wait for open then close.
// Nulling `onmessage` first ensures any frame already queued by the browser is dropped.
// Nulling `onclose` is load-bearing: it marks this as an INTENTIONAL close so the auto-reconnect
// handler (set in openSocket) never fires — only an unexpected drop should reconnect.
function closeSocket(ws: WebSocket) {
  ws.onmessage = null
  ws.onclose = null
  if (ws.readyState === WebSocket.CONNECTING) {
    ws.onopen = () => ws.close()
  } else {
    ws.onopen = null
    ws.close()
  }
}

export interface TraceLine {
  // 'skill' — a team skill was applied/loaded this turn (distinct dot color from a plain tool call).
  kind: 'tool' | 'text' | 'result' | 'skill'
  label: string
  detail?: string
  /** result lines only — true=ok, false=error. Drives the dot color (info vs negative). */
  ok?: boolean
}

export interface Turn {
  lines: TraceLine[]
  tools: number
  costUsd: number
  done: boolean
  startedAt: number
  sent: boolean // true once the turn has produced a reply — either via a messaging send tool (D-RFS-1) OR via the D-RFS-2 text-reply path (assistant_delta / assistant_text). Used as the FIFO-fallback predicate in tryBind when a message's runId doesn't match a pending turn (race/drop); also flips a sent placeholder out of the pending render in buildPendingRows (its committed reply is in flight). Was previously messaging-tool-only — D-RFS-2 turns never set it → tool-then-text turns visibly duplicated when the runId binding raced (2026-05-28 incident, B7).
  muted?: boolean // true for a turn-budget pause notice (renders Resume/adjust controls)
  runId?: string // the turn's runId — binds to the message carrying the same id by exact match (§4)
  // D-RFS-1 token streaming: the agent's reply (send_message `message` arg) accumulated live from
  // assistant_delta events, rendered in the pending placeholder with a caret so the bubble types out
  // (and voice TTS speaks early). `streaming` is true while deltas flow; cleared on turn_result, where
  // the committed message becomes the record.
  streamedText?: string
  streaming?: boolean
  // A finished `sent` turn holds its placeholder until its committed message renders (the reply
  // arrives on the channel-stream WS, the turn end on the activity WS — cross-socket ordering is
  // not guaranteed, and dropping the row at turn_result caused the per-stage bubble "blink").
  // This flag is the hold's deadline: stamped by a timer when the message never lands in THIS
  // channel (e.g. a cross-channel messaging-tool send), so buildPendingRows stops rendering it.
  commitExpired?: boolean
  // A non-messaging tool ran AFTER some reply text already streamed — the next text block is a
  // distinct segment. Set here, consumed on the next assistant_delta to inject a paragraph break so
  // the live preview doesn't mash segments together ("…schema.OK, I see…"). Lazy (consumed on next
  // text, not pushed at the tool) so a turn that ends on a tool leaves no trailing blank line.
  needsBreak?: boolean
  // Per-turn reliability telemetry — populated from `turn_result` event (F6 of LATENCY-AUDIT).
  latencyMs?: number
  ttftMs?: number
  cacheHitRate?: number // 0–1
  // Team skills applied to this turn — the influence path (`skill_applied` event) and the pull path (a
  // `skill_load` tool_use). Surfaced live as "skill used" chips + 'skill'-kind trace lines, then carried
  // onto the committed message's durable trace at relay time (runtime-api LiveTurnTracker).
  skills?: SkillRef[]
}

// Live per-thread turn budget for an agent: current count and the cap.
export interface AgentLimit {
  turn: number
  max: number
}

interface TLState {
  live: Map<string, Turn> // agentId -> in-progress turn
  pending: Map<string, Turn[]> // agentId -> finished turns awaiting a message
  bound: Map<string, Turn> // messageId -> trace
  limits: Map<string, AgentLimit> // agentId -> live per-thread turn budget
}

/**
 * Correlates each (online) member agent's live activity feed with the channel
 * transcript: streams in-progress turns, and binds a finished turn to that agent's
 * next message (FIFO).
 *
 * D-ACT-CHANNEL-SCOPE (2026-05-26 fix): the per-agent activity WS is opened with
 * `?channelId=<channelId>&since=<connection-time>` so the server-side filter
 * forwards ONLY:
 *   1. live events whose worker `channel` field matches THIS channel, AND
 *   2. lifecycle events (worker_start / persona_* / runtime_identity / control)
 *      which have no `channel` field — agent-global, kept for status.
 * The `since=<now>` opt-out of the durable replay-then-tail keeps brand-new
 * channel views from being polluted by 200 events of the agent's prior activity
 * in OTHER channels. Past messages already carry their own MessageTrace via
 * `attachReconstructedTraces` on read — we don't lose anything.
 */
// REPLY-FEEL P0 — per-stream client-side smoothness telemetry. One accumulator per live turn
// (keyed by agentId, since `live` holds at most one Turn per agent). recv gaps are wall-clock
// `Date.now()` deltas (matching the worker's `emit_ms`); wire-lag = recv_now - emit_ms gives the
// NATS+runtime-api+TCP-buffer contribution separately from model burstiness.
interface StreamMetrics {
  runId?: string
  firstRecvMs: number
  lastRecvMs: number
  count: number
  chars: number
  wireLagSamples: number[]
  recvGaps: number[]
  expectedSeq?: number
  seqGapCount: number
}
function pctMs(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
}

export function useChannelTimeline(channelId: string | null, _agentIds: string[], messages: ChannelMessage[]) {
  // `_agentIds` retained for callsite compatibility (channel UI passes it from
  // useChannels). With Wave D it's no longer needed for WS lifecycle — the
  // single channel-scoped socket multiplexes every member's activity
  // server-side. The leading underscore tells ESLint we intentionally don't
  // use it.
  const ref = useRef<TLState>({ live: new Map(), pending: new Map(), bound: new Map(), limits: new Map() })
  // P0 streaming metrics — keyed by agentId. One entry per in-flight streamed turn.
  const streamMetricsRef = useRef<Map<string, StreamMetrics>>(new Map())
  // Per-agent client-render pacers (P2). Decouples delta ARRIVAL from chat-bubble PAINT so model
  // bursts + NATS hiccups don't visibly stutter. Voice is unaffected (consumes deltas server-side).
  const pacersRef = useRef<Map<string, StreamPacer>>(new Map())
  // Commit-hold deadline timers (one per finished sent turn awaiting its committed message — see
  // Turn.commitExpired). Tracked so unmount/channel-switch can clear them; a fired timer that
  // outlives its channel no-ops (it re-checks the CURRENT pending queue before stamping).
  const commitTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const pacerRafRef = useRef<number | null>(null)
  const messagesRef = useRef<ChannelMessage[]>(messages)
  messagesRef.current = messages
  // Wave D — ONE channel-scoped WS instead of N per-agent sockets. The backend
  // (`AgentChannelActivityWebSocketService`) subscribes to the workspace-wide
  // activity wildcard `t.<ws>.agents.activity.>` and filters by the `channel`
  // field in the payload (worker stamps it). 10-member channel: 10 sockets → 1.
  // See docs/specs/WORKSPACE-WEB-PERFORMANCE.md §6.4 D1.
  const channelRef = useRef<string | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  // Backoff state for the single channel socket. Replaces the per-agent
  // reconnectRef Map — one connection, one backoff timer.
  const reconnectRef = useRef<{ timer: ReturnType<typeof setTimeout>; attempts: number } | null>(null)
  // Last activity timestamp seen across THIS channel's stream — the `since`
  // cursor on reconnect so we replay only the gap (replay is channel-filtered
  // + capped server-side).
  const lastSeenRef = useRef<string | null>(null)
  // Per-channel `lastSeen` so the operator's in-flight thinking SURVIVES a
  // channel switch round-trip. Without this, channel change reset the cursor
  // to `null` → openSocket() opened with `since=now` → any agent already
  // streaming a reply in the OTHER channel had its `assistant_delta` frames
  // permanently dropped during the gap. (Operator-reported: "thinking
  // placeholder never shows". Audit R5 / D5.)
  const lastSeenByChannelRef = useRef<Map<string, string>>(new Map())
  const [tick, forceBump] = useReducer((x: number) => x + 1, 0)
  // R8 — `structVersion` is a SECOND signal that only increments on STRUCTURAL
  // events (turn start/end, scope_handoff, muted, message bound). `tick` still
  // increments on every event (incl. assistant_delta growth) so the virtualizer
  // re-measures + PendingBody re-renders. The items memo in MessageList
  // depends on `structVersion` only — pure delta growth doesn't trigger O(N)
  // items rebuilds anymore. The per-streaming-row update flows via a
  // primitive `streamingTick` prop read at render time (defeats default-memo
  // only for the streaming rows, not every visible row).
  const [structVersion, forceStruct] = useReducer((x: number) => x + 1, 0)
  // RAF-coalesced bump (R3 / A5). Activity events arrive at 50+/sec during a
  // streamed reply; without coalescing every event re-runs the downstream
  // memos (items, liveSig, …) which are O(N) over the message list. We keep
  // mutating the Maps in place (cheap, no allocations) but only flip `tick`
  // once per animation frame — enough for visual fidelity, far less work than
  // per-event. The pending-RAF id lives in a ref so React doesn't see it as
  // state; cleared on flush + on unmount.
  const rafRef = useRef<number | null>(null)
  // Track whether a structural event occurred since the last flush. Set inside
  // bump(true); read + cleared on flush. Coalesces N structural events in one
  // frame into a single structVersion bump.
  const pendingStructRef = useRef(false)
  const bump = (isStruct: boolean) => {
    if (isStruct) pendingStructRef.current = true
    if (rafRef.current !== null) return
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const wantStruct = pendingStructRef.current
      pendingStructRef.current = false
      if (wantStruct) forceStruct()
      forceBump()
    })
  }
  const tryBind = (): boolean => {
    const s = ref.current
    let changed = false
    for (const m of messagesRef.current) {
      // System rows (channel-mutation events) aren't authored — they never need a trace binding.
      if (m.kind === 'system') continue
      if (m.from === getOperatorId() || s.bound.has(m.id)) continue
      const q = s.pending.get(m.from)
      if (q && q.length) {
        // Exact binding (AGENT-TURN-AND-ORDERING.md §4): when the message carries its turn's runId,
        // bind THAT turn — correct even if turns finished out of order or overlapped. Otherwise fall
        // back to FIFO over turns that actually SENT a message — never a "thought, no reply" turn,
        // which would mislabel this message (Bug 4); non-sent turns stay pending and render standalone.
        let idx = m.runId ? q.findIndex((t) => t.runId === m.runId) : -1
        if (idx === -1) idx = q.findIndex((t) => t.sent)
        if (idx !== -1) {
          s.bound.set(m.id, q.splice(idx, 1)[0])
          changed = true
        }
      }
    }
    return changed
  }

  // Open ONE per-channel WS that yields events for every agent active in this
  // channel. The handler dispatches by the event's `agent` field (worker
  // stamps it). Member-set changes (`agentIds`) no longer reopen sockets —
  // they're just for the UI to know which agents to render placeholders for.
  useEffect(() => {
    const startTurn = (agentId: string) =>
      ref.current.live.set(agentId, { lines: [], tools: 0, costUsd: 0, done: false, startedAt: Date.now(), sent: false })

    // Pacer RAF loop — drains every live pacer once per frame, writes the released chars into the
    // corresponding Turn.streamedText, and re-arms while any pacer still has tail. Self-stops when
    // every pacer is empty; re-armed on the next push via armDrain(). One RAF for the whole
    // channel (not one per agent) so N concurrent streams cost one frame's worth of overhead.
    const drainPacers = () => {
      pacerRafRef.current = null
      const s = ref.current
      let painted = false
      let pending = false
      for (const [agentId, pacer] of pacersRef.current) {
        const t = s.live.get(agentId)
        if (!t) {
          // Live turn died without scope_handoff/turn_result (worker crash, NATS drop, etc.).
          // Drop the orphaned pacer rather than spinning RAF forever painting into nowhere.
          pacersRef.current.delete(agentId)
          continue
        }
        const chunk = pacer.tick()
        if (chunk) {
          t.streamedText = (t.streamedText ?? '') + chunk
          t.streaming = true
          painted = true
        }
        if (pacer.size() > 0) pending = true
      }
      // We're already inside a RAF callback — call the reducer dispatch DIRECTLY instead of going
      // through bump() (which would schedule a SECOND RAF). Saves one frame (~16ms) on first-paint
      // latency. React 19 batches state updates within the same task, so multiple forceBump calls
      // from this loop and from other event handlers in the same frame coalesce naturally.
      if (painted) forceBump()
      if (pending) pacerRafRef.current = requestAnimationFrame(drainPacers)
    }
    const armDrain = () => {
      if (pacerRafRef.current !== null) return
      pacerRafRef.current = requestAnimationFrame(drainPacers)
    }

    const handle = (agentId: string, e: ActivityEvent) => {
      const s = ref.current
      if (e.t) {
        lastSeenRef.current = e.t // advance the replay cursor for reconnects
        // Stamp it per channel too so re-entry to this channel resumes from the
        // last seen frame instead of `since=now` (which would lose any reply
        // mid-stream during the gap — audit R5 / D5).
        if (channelRef.current) lastSeenByChannelRef.current.set(channelRef.current, e.t)
      }
      switch (e.event) {
        case 'inbox_recv':
          if (typeof e.threadMax === 'number') s.limits.set(agentId, { turn: e.threadTurn ?? 0, max: e.threadMax })
          startTurn(agentId)
          break
        case 'session_init':
          if (!s.live.get(agentId)) startTurn(agentId)
          break
        case 'tool_use': {
          if (!s.live.get(agentId)) startTurn(agentId)
          const t = s.live.get(agentId) as Turn
          if (e.run) t.runId = e.run
          const tool = e.tool ?? 'tool'
          // Messaging-send tools ARE the chat reply — mark the turn `sent` (so it binds) but render
          // no step (the bubble already shows it). Everything else becomes one humanized line, so the
          // live trace reads identically to the durable trace — never raw JSON. (count visible tools)
          // D-RFS-2: this is now ONE of two paths that flip t.sent — the assistant_delta/assistant_text
          // path (text-reply) is the other. Both mean "this turn produced a reply".
          if (isMessagingTool(tool)) { t.sent = true; break }
          // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — carry the acting human
          // (when the worker stamped it on the tool_use) onto the line for the "acting as {name}" chip.
          const line = toolLine(tool, e.input, typeof e.actingPrincipalId === 'string' ? e.actingPrincipalId : undefined)
          if (line) { t.lines.push(line); t.tools++ }
          // A skill_load records "skill used" on the turn (drives the live + durable chip).
          const sk = skillRefFromTool(tool, e.input)
          if (sk) t.skills = recordSkill(t.skills, sk)
          // If reply text already streamed before this tool, the text that follows is a new segment
          // — flag it so the next delta starts a fresh paragraph (see Turn.needsBreak).
          if (t.streaming || (t.streamedText?.length ?? 0) > 0) t.needsBreak = true
          break
        }
        case 'skill_applied': {
          // INFLUENCE path — a team skill's RULES were inline-pushed into this turn (no tool call). Add a
          // 'skill' trace line + record it for the chip; not counted as a tool (framing, not a step).
          if (!s.live.get(agentId)) startTurn(agentId)
          const t = s.live.get(agentId) as Turn
          if (e.run) t.runId = e.run
          const name = typeof e.skill === 'string' ? e.skill : ''
          if (name) {
            const title = (typeof e.title === 'string' && e.title.trim()) || titleizeSkill(name)
            t.lines.push({ kind: 'skill', label: `Applied skill "${title}"` })
            t.skills = recordSkill(t.skills, { name, title })
          }
          break
        }
        case 'tool_result': {
          if (!s.live.get(agentId)) startTurn(agentId)
          const t = s.live.get(agentId) as Turn
          if (e.run) t.runId = e.run
          const tool = e.tool ?? 'tool'
          // Result lines pair under the call; messaging-sends produce no separate reply line
          // (the bubble IS the reply) and don't count for t.tools (already counted on tool_use).
          const line = resultLine(tool, e.ok, e.content, e.structuredContent)
          if (line) t.lines.push(line)
          break
        }
        case 'assistant_text': {
          // D-RFS-2 (2026-05-28): the model's text block IS the reply (no longer "narration prose"
          // separate from a send_message tool reply). For streaming engines (claude/openai/codex)
          // the body was already populated incrementally via assistant_delta → streamedText; the
          // post-stream assistant_text is just a whole-block confirmation. Pushing it into lines
          // here ALSO renders it as a trace line under the streamed body → DUPLICATE TEXT in the
          // bubble (the operator's 2026-05-28 incident). Skip the lines push when streaming
          // populated the body. For non-streaming engines (gemini), assistant_text is the ONLY
          // text source → populate streamedText so the PendingBody still renders the reply.
          // Flip t.sent so the FIFO fallback in tryBind can bind this turn even when runId match
          // fails (race/drop) — without this, a tool-then-text turn (lines.length > 0) leaves the
          // pending placeholder live AND renders the committed message → visible duplicate.
          if (!s.live.get(agentId)) startTurn(agentId)
          const t = s.live.get(agentId) as Turn
          if (e.run) t.runId = e.run
          if (e.text && !t.streamedText) { t.streamedText = e.text; t.streaming = false }
          if (e.text) t.sent = true
          break
        }
        case 'assistant_delta': {
          // D-RFS-1: incremental chars of the send_message reply — accumulate into the live turn so
          // the pending placeholder types out. Arrival order == emit order on this single ordered
          // per-agent socket, so we append (the wire `seq` is only a redelivery tiebreaker).
          // First non-empty delta marks the turn as REPLY-PRODUCING (D-RFS-2) — see assistant_text
          // for the rationale.
          //
          // R8 + pendingRows gate — a turn renders its placeholder only once it has STARTED producing
          // output (hasStarted). For a pure-text reply (no preceding tool_use) the first text delta is
          // what starts it, so it is a STRUCTURAL change: the row first appears. Promote that one delta
          // to a struct bump so the row surfaces this frame; later deltas stay non-structural (the
          // default bump below) so a 60Hz stream doesn't rebuild the O(N) items list — the typewriter
          // flows through the per-row streamingTick instead. `startsRow` is true when the turn is
          // brand-new OR was still in the silent "deciding" phase (inbox_recv created it, no output yet).
          const existing = s.live.get(agentId)
          const startsRow = !existing || !hasStarted(existing)
          if (!existing) startTurn(agentId)
          const t = s.live.get(agentId) as Turn
          if (e.run) t.runId = e.run
          if (e.text) {
            // P2 — push into the per-agent pacer instead of mutating streamedText directly.
            // The pacer RAF loop drains it at an adaptive rate so model bursts (15ms apart) and
            // network hiccups (200ms gaps) both render at a steady ~80 c/s typewriter rate.
            let pacer = pacersRef.current.get(agentId)
            if (!pacer) { pacer = new StreamPacer(); pacersRef.current.set(agentId, pacer) }
            // A tool ran between this text and the previous segment — separate them with a blank
            // line so ChatMarkdown renders distinct paragraphs instead of "…prev.next…".
            if (t.needsBreak) { pacer.push('\n\n'); t.needsBreak = false }
            pacer.push(e.text)
            t.streaming = true
            t.sent = true
            armDrain()
          }
          // P0 streaming metrics — wall-clock recv gap + wire lag (recv - emit_ms) + seq drop count.
          // Keyed by agentId; one accumulator per live turn. Cleared in turn_result.
          {
            const now = Date.now()
            let m = streamMetricsRef.current.get(agentId)
            if (!m) {
              m = { runId: e.run, firstRecvMs: now, lastRecvMs: now, count: 0, chars: 0, wireLagSamples: [], recvGaps: [], expectedSeq: undefined, seqGapCount: 0 }
              streamMetricsRef.current.set(agentId, m)
            } else {
              // PERF-DEEP §5.10 — cap rolling tail at 1000 samples. Long turns at 50Hz delta
              // rate would accumulate 3000+ entries/turn unbounded; p95/p99 shifts ≤15ms with
              // a 1000-sample window (acceptable telemetry skew per `feedback-no-ux-latency-from-analytics`).
              if (m.recvGaps.length >= 1000) m.recvGaps.shift()
              m.recvGaps.push(now - m.lastRecvMs)
              m.lastRecvMs = now
            }
            m.count += 1
            m.chars += e.text?.length ?? 0
            if (typeof e.emit_ms === 'number') {
              if (m.wireLagSamples.length >= 1000) m.wireLagSamples.shift()
              m.wireLagSamples.push(now - e.emit_ms)
            }
            if (typeof e.seq === 'number') {
              if (m.expectedSeq !== undefined && e.seq > m.expectedSeq) m.seqGapCount += e.seq - m.expectedSeq
              m.expectedSeq = e.seq + 1
            }
          }
          // The first text delta started the row (see startsRow above) — bump struct directly so the
          // placeholder surfaces this frame (the default bump(false) at the bottom skips struct for
          // deltas). A text-less delta on a not-yet-started turn changes nothing visible → no bump.
          if (startsRow && e.text) bump(true)
          break
        }
        case 'turn_result': {
          const t = s.live.get(agentId)
          if (t) {
            // P2 — flush any paced-but-not-yet-painted tail into streamedText BEFORE the
            // committed-message swap, so the swap doesn't show a truncated bubble. Idempotent.
            const pacer = pacersRef.current.get(agentId)
            if (pacer) {
              const rest = pacer.flush()
              if (rest) t.streamedText = (t.streamedText ?? '') + rest
              pacersRef.current.delete(agentId)
            }
            if (e.run) t.runId = e.run
            t.done = true
            t.streaming = false // committed message takes over from the streamed preview
            t.costUsd = e.cost_usd ?? 0
            if (e.latency_ms !== undefined) t.latencyMs = e.latency_ms
            if (e.ttft_ms !== undefined) t.ttftMs = e.ttft_ms
            if (e.cache_hit_rate !== undefined) t.cacheHitRate = e.cache_hit_rate
            const q = s.pending.get(agentId) ?? []
            q.push(t)
            s.pending.set(agentId, q)
            s.live.delete(agentId)
            tryBind()
            // A sent turn now HOLDS its placeholder until the committed message renders (the
            // cross-socket blink fix — see Turn.commitExpired). Bound the hold: if the message
            // hasn't landed in this channel within the deadline (cross-channel send, dropped
            // frame), expire the hold so the placeholder can't linger forever. tryBind removing
            // the turn from `pending` (message arrived) makes the timer a no-op.
            if (t.sent) {
              const timer = setTimeout(() => {
                commitTimersRef.current.delete(timer)
                if (ref.current.pending.get(agentId)?.includes(t) && !t.commitExpired) {
                  t.commitExpired = true
                  bump(true)
                }
              }, 10_000)
              commitTimersRef.current.add(timer)
            }
          }
          // P0 streaming metrics — log on turn_result, then clear. Uses the workspace-web app logger
          // (dev-only by design — `log.info` is a no-op in prod builds). Worker-side aggregates flow
          // to Sentry via the worker's `log()` Sentry sink, so the production observability path is
          // covered. Dev breadcrumbs here let us localize wire vs render contribution session-by-session.
          const m = streamMetricsRef.current.get(agentId)
          if (m && m.count > 0) {
            const sortedGaps = [...m.recvGaps].sort((a, b) => a - b)
            const sortedLag = [...m.wireLagSamples].sort((a, b) => a - b)
            const spanMs = m.lastRecvMs - m.firstRecvMs
            log.info('streaming.metrics', {
              agentId,
              runId: m.runId ?? e.run,
              channelId: channelRef.current,
              recv_count: m.count,
              recv_chars: m.chars,
              recv_span_ms: spanMs,
              recv_gap_p50_ms: pctMs(sortedGaps, 0.5),
              recv_gap_p95_ms: pctMs(sortedGaps, 0.95),
              recv_gap_p99_ms: pctMs(sortedGaps, 0.99),
              recv_chars_per_sec: spanMs > 0 ? Math.round((1000 * m.chars) / spanMs) : 0,
              wire_lag_p50_ms: pctMs(sortedLag, 0.5),
              wire_lag_p95_ms: pctMs(sortedLag, 0.95),
              seq_gap_count: m.seqGapCount,
              // Worker-side aggregates for side-by-side comparison (wire vs render).
              worker_delta_gap_p95_ms: e.delta_gap_p95_ms,
              worker_chars_per_sec: e.chars_per_sec,
              worker_ttft_ms: e.ttft_ms,
            })
            streamMetricsRef.current.delete(agentId)
          }
          break
        }
        case 'scope_handoff': {
          // The agent's turn moved to a different scope (a thread reply, by design — see
          // D-ACT-CHANNEL-SCOPE follow-up in agent-worker.ts). Drop the live entry cleanly so the
          // LiveRow under the operator's message disappears immediately; subsequent events for this
          // turn arrive on the thread's WS subscription, not ours. We don't push to `pending` —
          // there's no message to bind to in this scope (the reply went elsewhere) so a pending
          // entry would render as an orphan FinishedTraceRow that never resolves.
          if (s.live.has(agentId)) s.live.delete(agentId)
          // Drop the pacer too — any buffered tail belongs to the OLD scope and would paint into a
          // turn that's already vanished. The thread's own useChannelTimeline opens a fresh pacer.
          pacersRef.current.delete(agentId)
          break
        }
        case 'muted': {
          // The agent intentionally paused this thread (turn budget) instead of silently dropping it.
          // Surface it as a standalone notice with the real cap + Resume/adjust controls (muted:true);
          // sent:false so it never binds to a message.
          const limit = e.limit ?? e.threadMax ?? 0
          if (limit) s.limits.set(agentId, { turn: limit, max: limit })
          const q = s.pending.get(agentId) ?? []
          q.push({ lines: [{ kind: 'text', label: `⏸ Paused — ${limit} turns/min rate limit (auto-resumes as it cools down)` }], tools: 0, costUsd: 0, done: true, startedAt: Date.now(), sent: false, muted: true })
          s.pending.set(agentId, q)
          break
        }
        case 'thread_budget_set': {
          const prev = s.limits.get(agentId)
          if (typeof e.limit === 'number') s.limits.set(agentId, { turn: prev?.turn ?? 0, max: e.limit })
          break
        }
        case 'resumed': {
          const prev = s.limits.get(agentId)
          s.limits.set(agentId, { turn: 0, max: e.limit ?? prev?.max ?? 0 })
          break
        }
        default:
          return
      }
      // R8 — only `assistant_delta` is pure content-growth on an existing live turn;
      // every other event shifts the row structure (start/end of turn, line added,
      // first text block, muted, budget, scope handoff). Sub-100µs to classify, but
      // suppresses 60Hz items-memo rebuilds during a streamed reply.
      bump(e.event !== 'assistant_delta')
    }

    // Open the single channel WS. closeSocket() nulls `onclose`, so the
    // reconnect path fires ONLY on a real drop — never on intentional teardown.
    const openSocket = () => {
      const ch = channelRef.current
      if (!ch) return
      // First open → since=now (nothing in flight yet). Reconnect → since=last-seen
      // so the server's replay-then-tail backfills the turn frames we missed
      // while disconnected (channel-filtered + capped).
      const since = encodeURIComponent(lastSeenRef.current ?? new Date().toISOString())
      const ws = new WebSocket(wsUrl(`/api/sandbox/channels/${encodeURIComponent(ch)}/activity?since=${since}`))
      ws.onmessage = (ev) => {
        try {
          const e = JSON.parse(ev.data) as ActivityEvent
          // The hello frame carries `type:'connected'` — skip it. Worker NDJSON
          // events carry `agent` (the per-event field). Without `agent` the
          // event is unroutable in the multiplexed feed.
          if (e.type === 'connected') return
          const agentId = e.agent
          if (typeof agentId === 'string' && agentId.length > 0) handle(agentId, e)
        } catch { /* ignore */ }
      }
      ws.onopen = () => { if (reconnectRef.current) reconnectRef.current.attempts = 0 }
      ws.onclose = () => {
        if (socketRef.current !== ws) return // replaced/removed → not ours to revive
        if (channelRef.current !== ch) return // channel moved on
        const attempts = (reconnectRef.current?.attempts ?? 0) + 1
        // Exponential backoff with ±25% jitter (mirrors sharedWebSocket.computeBackoffMs). Without
        // jitter every tab + open thread panel reconnects on the identical 1.5/3/6/12/15s schedule, so
        // a runtime-api bounce produces a synchronized cross-tab thundering herd. This socket stays
        // bespoke (not on the shared pool) because its replay-then-tail `since=` cursor changes the URL
        // per reconnect, which the pool's URL-keyed dedupe can't model — but it gets the pool's jitter.
        const base = Math.min(1500 * 2 ** (attempts - 1), 15000) // 1.5s→3s→6s→12s→15s cap
        const delay = base * (0.75 + Math.random() * 0.5)
        const timer = setTimeout(() => {
          reconnectRef.current = null
          if (channelRef.current === ch) openSocket()
        }, delay)
        reconnectRef.current = { timer, attempts }
      }
      socketRef.current = ws
    }

    // Channel change → tear everything down (state was scoped to the old channel).
    if (channelRef.current !== channelId) {
      if (reconnectRef.current) {
        clearTimeout(reconnectRef.current.timer)
        reconnectRef.current = null
      }
      if (socketRef.current) {
        closeSocket(socketRef.current)
        socketRef.current = null
      }
      // Restore the per-channel cursor (set by previous handle() calls on this
      // channel) so the next openSocket() replays from there instead of `now`.
      // Falls back to `null` for never-seen channels (first visit), which
      // matches the original `since=now` behavior (no replay of older history).
      lastSeenRef.current = channelId ? lastSeenByChannelRef.current.get(channelId) ?? null : null
      ref.current = { live: new Map(), pending: new Map(), bound: new Map(), limits: new Map() }
      // Drop any in-flight pacers + metrics from the old channel; cancel the pacer RAF so we don't
      // paint into the now-empty live map. Re-armed by the next push on this (new) channel.
      pacersRef.current.clear()
      streamMetricsRef.current.clear()
      // Commit-hold timers belong to the old channel's turns — clear them (a fired stale timer
      // would no-op anyway, but don't keep dead timers around).
      for (const timer of commitTimersRef.current) clearTimeout(timer)
      commitTimersRef.current.clear()
      if (pacerRafRef.current !== null) {
        cancelAnimationFrame(pacerRafRef.current)
        pacerRafRef.current = null
      }
      channelRef.current = channelId
      bump(true) // channel switch wipes all state — structural
    }

    if (!channelId) return
    // Open the single channel WS if not already connected. agentIds is no
    // longer used for socket lifecycle — it's just a UI hint for which agents
    // the channel has (member set). Member changes don't churn the WS.
    if (!socketRef.current) openSocket()
  }, [channelId])

  // Unmount-only cleanup — close the channel socket + cancel pending RAF + any
  // pending reconnect timer. The main effect doesn't carry a declarative
  // cleanup because that would re-fire on every render — we tear down only
  // on channel change (handled inline above) or unmount (here).
  useEffect(() => {
    // Capture the ref Map itself (not its current contents) so the eslint react-hooks/exhaustive-deps
    // rule is satisfied at cleanup. Maps are reference types — `pacers.clear()` still clears the
    // same instance the rest of the hook uses.
    const pacers = pacersRef.current
    const commitTimers = commitTimersRef.current
    return () => {
      for (const timer of commitTimers) clearTimeout(timer)
      commitTimers.clear()
      if (reconnectRef.current) {
        clearTimeout(reconnectRef.current.timer)
        reconnectRef.current = null
      }
      if (socketRef.current) {
        closeSocket(socketRef.current)
        socketRef.current = null
      }
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      if (pacerRafRef.current !== null) {
        cancelAnimationFrame(pacerRafRef.current)
        pacerRafRef.current = null
      }
      pacers.clear()
    }
  }, [])

  // Bind finished turns as new messages arrive (covers message-before-turn_result races).
  // `tryBind` reads from `messagesRef.current` (stable ref) and `bump` is a reducer dispatch
  // (also stable), so re-running only on `messages` change is correct without further deps.
  useEffect(() => {
    if (tryBind()) bump(true) // bound = pending → bound, structural
  }, [messages])

  // `tick` increments on every activity event (incl. assistant_delta growth) — consumers that need to
  // observe live content changes (virtualizer re-measure, per-row streamingTick) read this.
  // `structVersion` only increments on STRUCTURAL events (turn start/end, line add, scope_handoff,
  // muted, bind). Use it for memos that rebuild the list shape (e.g. MessageList.items), so a 60Hz
  // assistant_delta storm doesn't trigger O(N) items rebuilds — only the streaming row's body updates.
  return { live: ref.current.live, bound: ref.current.bound, pending: ref.current.pending, limits: ref.current.limits, tick, structVersion }
}
