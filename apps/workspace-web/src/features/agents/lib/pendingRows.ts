import type { ChatMessage } from '../types'
import type { Turn } from '../hooks/useChannelTimeline'

const EMPTY_SET: ReadonlySet<string> = new Set()

// A trailing placeholder row synthesized from the live/pending turn maps. Shared by the channel
// (MessageList) and thread (ThreadView) lists so both render an in-flight turn identically.
//   • 'pending' — an in-flight or thought-only turn, rendered through MessageRow so its header
//     (avatar + persona-name + time) is byte-identical to the real reply it becomes.
//   • 'paused'  — a turn-budget pause notice, qualitatively different (Resume/+10 controls).
export type PendingRow =
  | { kind: 'pending'; key: string; agentId: string; turn: Turn; msg: ChatMessage }
  | { kind: 'paused'; key: string; agentId: string; turn: Turn }

// The virtualizer key for a committed message. The FIRST message carrying a given runId keys by
// that runId, so the in-flight placeholder keyed by the same runId swaps into THIS row in place
// when the turn ends. A turn that publishes more than one reply stamps them all with the same
// runId (the reply tools inject the turn's runId — see agent-worker mcp/asTools.ts), so any later
// message with an already-seen runId falls back to its own id — otherwise two rows share a key.
export function committedMessageKey(msg: { id: string; runId?: string }, seen: Set<string>): string {
  const rid = msg.runId
  if (!rid) return msg.id
  if (seen.has(rid)) return msg.id
  seen.add(rid)
  return rid
}

// A ChatMessage shell wrapping a live Turn. `pending: true` re-uses the optimistic flag; the row is
// keyed by `runId` (when known) so it is the SAME React node as the real message that carries the
// same runId — the body swaps in place instead of one row vanishing while another appears.
export function synthPendingMessage(agentId: string, turn: Turn, channelId: string): ChatMessage {
  return {
    kind: 'chat',
    id: turn.runId ? `pending:${turn.runId}` : `pending:${agentId}:${turn.startedAt}`,
    channelId,
    from: agentId,
    content: '',
    timestamp: new Date(turn.startedAt).toISOString(),
    mentions: [],
    pending: true,
    runId: turn.runId,
  }
}

// The runIds of agents with an ACTIVE live (in-progress) turn. The live placeholder holds the
// runId key and shows the streaming state for the whole turn; the committed reply (which a turn
// publishes BEFORE its `turn_result` fires) is represented by that placeholder, so the message
// list skips rendering it separately until the turn ends — that is what keeps the "working…"
// state visible for the full turn AND avoids two rows sharing the runId key.
export function liveRunIdsOf(live: Map<string, Turn>): Set<string> {
  const ids = new Set<string>()
  for (const turn of live.values()) if (turn.runId) ids.add(turn.runId)
  return ids
}

// Has a turn STARTED producing output? True once it has a trace line, has flipped `sent` (a reply
// tool, or the first streamed delta / text block), or has accumulated streamed text. Before that a
// live turn is only "received, deciding" — every channel member hits this on fan-out and most stay
// silent. This is the single gate shared by the placeholder render (below) and the hook's
// struct-bump on first delta (useChannelTimeline) so the two can never drift: the row appears in the
// items list exactly when — and only when — this flips true.
export function hasStarted(turn: Turn): boolean {
  return turn.lines.length > 0 || turn.sent || (turn.streamedText?.length ?? 0) > 0
}

// Build the trailing placeholder rows from the live + pending turn maps.
//
// A LIVE turn renders a placeholder once it has STARTED producing output — a trace line, a sent
// reply, or streamed text (see `hasStarted`). The bare "deciding" phase (inbox_recv / session_init,
// before any output) renders nothing: in a fan-out channel every live member receives the message
// and runs a turn to decide whether to answer, but most stay silent — a "thinking…" row for each
// the instant it arrives is noise. Gating on first output means the row appears when the agent is
// actually responding, not when it merely received the message. The placeholder is then visible for
// the rest of the turn (the message list skips the committed reply meanwhile, see liveRunIdsOf);
// when the turn ends the live entry is gone and the real message — keyed by the same runId — takes
// its slot in place (no vanish-and-reappear jump).
//
// A `sent` finished turn KEEPS its placeholder until the committed message is actually rendered
// (committedRunIds) — the reply travels on a different WebSocket (channel stream) than the
// turn_result that ends the turn (activity stream), so cross-socket ordering is not guaranteed.
// Dropping the placeholder at turn_result let the race collapse the whole streamed bubble for a
// beat and re-grow it when the message landed — the per-stage "blink" that made multi-stage turns
// unreadable. Holding the slot makes the swap truly in-place (same runId key, near-equal height).
// Two guards bound the hold:
//   • committedRunIds — the same-frame suppression when the message (runId-stamped) renders;
//   • commitExpired — a hook-side deadline (useChannelTimeline) for replies that will NEVER land
//     here (e.g. a cross-channel messaging-tool send), so a placeholder can't linger forever.
// B7 note (2026-05-28 duplicate incident): the old blunt `sent` skip was the duplicate fix. The
// guarantee now comes from committedRunIds (runId-matched messages suppress same-frame) plus
// tryBind (a runId-less message FIFO-binds the sent turn out of `pending` one frame later), so the
// worst degraded case is one frame of overlap instead of a permanent duplicate — or a permanent
// blink. A `muted` turn becomes a paused notice. A finished thought-only turn (never replied)
// renders only when it has something to show (matches the old FinishedTraceRow, which rendered
// null at zero lines). Everything is ordered chronologically at the tail.
export function buildPendingRows(
  live: Map<string, Turn>,
  pending: Map<string, Turn[]>,
  channelId: string,
  // runIds that already have a committed message rendered in the list. A placeholder and its
  // committed reply are keyed by the SAME runId for the in-place swap, so rendering both at once
  // is a duplicate React key. The `live`-skip in the list builder covers the in-flight window, but
  // a turn whose `sent` flag never arrived (dropped tool_use frame) sits in `pending` while its
  // reply is already committed — guard that here so the committed message always wins (it IS the
  // turn's outcome) and a lost activity frame can never produce two rows sharing a runId.
  committedRunIds: ReadonlySet<string> = EMPTY_SET,
): PendingRow[] {
  const committed = (turn: Turn) => !!turn.runId && committedRunIds.has(turn.runId)
  const placeholders: { agentId: string; turn: Turn }[] = []
  for (const [agentId, turn] of live.entries()) if (hasStarted(turn) && !committed(turn)) placeholders.push({ agentId, turn })
  for (const [agentId, queue] of pending.entries()) {
    for (const turn of queue) {
      if (turn.muted || committed(turn)) continue
      // Sent turns hold their slot until the committed message renders (or the hook's commit
      // deadline expires — see the header comment); thought-only turns render when they have lines.
      if (turn.sent ? turn.commitExpired : turn.lines.length === 0) continue
      placeholders.push({ agentId, turn })
    }
  }
  placeholders.sort((a, b) => a.turn.startedAt - b.turn.startedAt)

  const rows: PendingRow[] = placeholders.map(({ agentId, turn }) => ({
    kind: 'pending' as const,
    key: turn.runId ?? `pending:${agentId}:${turn.startedAt}`,
    agentId,
    turn,
    msg: synthPendingMessage(agentId, turn, channelId),
  }))
  for (const [agentId, queue] of pending.entries()) {
    for (const turn of queue) {
      if (!turn.muted) continue
      rows.push({ kind: 'paused', key: `paused:${agentId}:${turn.startedAt}`, agentId, turn })
    }
  }
  return rows
}
