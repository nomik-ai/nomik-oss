import { describe, it, expect } from 'vitest'
import { buildPendingRows, committedMessageKey, hasStarted, liveRunIdsOf, synthPendingMessage } from './pendingRows'
import type { Turn } from '../hooks/useChannelTimeline'

const mkTurn = (over: Partial<Turn> = {}): Turn => ({
  lines: [], tools: 0, costUsd: 0, done: false, startedAt: 1000, sent: false, ...over,
})
const liveMap = (e: Record<string, Turn>) => new Map(Object.entries(e))
const pendingMap = (e: Record<string, Turn[]>) => new Map(Object.entries(e))

describe('synthPendingMessage', () => {
  it('keys by runId when present and re-uses the optimistic pending flag', () => {
    const msg = synthPendingMessage('agentA', mkTurn({ runId: 'R1', startedAt: 5 }), 'chan')
    expect(msg).toMatchObject({ id: 'pending:R1', from: 'agentA', channelId: 'chan', content: '', pending: true, runId: 'R1' })
    expect(msg.timestamp).toBe(new Date(5).toISOString())
  })

  it('falls back to agent+startedAt when the turn has no runId', () => {
    const msg = synthPendingMessage('agentA', mkTurn({ startedAt: 42 }), 'chan')
    expect(msg.id).toBe('pending:agentA:42')
    expect(msg.runId).toBeUndefined()
  })
})

describe('liveRunIdsOf', () => {
  it('collects runIds of live turns, ignoring turns that have not got one yet', () => {
    const ids = liveRunIdsOf(liveMap({ a: mkTurn({ runId: 'R1' }), b: mkTurn() }))
    expect([...ids]).toEqual(['R1'])
  })
})

describe('hasStarted', () => {
  it('is false for a turn that only just arrived (no line, not sent, no streamed text)', () => {
    expect(hasStarted(mkTurn())).toBe(false)
    expect(hasStarted(mkTurn({ runId: 'R1', streamedText: '' }))).toBe(false)
  })

  it('is true once the turn has a trace line, a sent flag, or streamed text', () => {
    expect(hasStarted(mkTurn({ lines: [{ kind: 'tool', label: 'read' }] }))).toBe(true)
    expect(hasStarted(mkTurn({ sent: true }))).toBe(true)
    expect(hasStarted(mkTurn({ streamedText: 'h' }))).toBe(true)
  })
})

describe('committedMessageKey', () => {
  it('keys a runId-less message by its id', () => {
    expect(committedMessageKey({ id: 'm1' }, new Set())).toBe('m1')
  })

  it('keys the first message of a runId by that runId and records it', () => {
    const seen = new Set<string>()
    expect(committedMessageKey({ id: 'm1', runId: 'R' }, seen)).toBe('R')
    expect(seen.has('R')).toBe(true)
  })

  it('falls back to id for a second message sharing a runId (one turn, multiple replies)', () => {
    const seen = new Set<string>()
    expect(committedMessageKey({ id: 'm1', runId: 'R' }, seen)).toBe('R')
    expect(committedMessageKey({ id: 'm2', runId: 'R' }, seen)).toBe('m2')
  })
})

describe('buildPendingRows', () => {
  it('returns nothing for empty maps', () => {
    expect(buildPendingRows(new Map(), new Map(), 'c')).toEqual([])
  })

  it('does NOT render a live turn still deciding (received, no output yet)', () => {
    // The bare inbox_recv / session_init phase: a live turn with no line, no sent, no streamed text.
    // Every channel member hits this on fan-out and most stay silent — it must render nothing.
    const rows = buildPendingRows(liveMap({ a: mkTurn({ runId: 'R1' }) }), new Map(), 'c')
    expect(rows).toEqual([])
  })

  it('renders a live turn once it streams a reply, keyed by runId (visible for the rest of the turn)', () => {
    const rows = buildPendingRows(liveMap({ a: mkTurn({ runId: 'R1', sent: true, streamedText: 'hel' }) }), new Map(), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'R1', agentId: 'a' })
  })

  it('renders a live turn that flipped sent (messaging reply) before any line or streamed text', () => {
    const rows = buildPendingRows(liveMap({ a: mkTurn({ runId: 'R2', sent: true }) }), new Map(), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'R2' })
  })

  it('renders a live turn that ran a tool (has lines) before its runId arrives', () => {
    const rows = buildPendingRows(liveMap({ a: mkTurn({ startedAt: 9, lines: [{ kind: 'tool', label: 'read' }] }) }), new Map(), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'pending:a:9' })
  })

  // Commit hold (the per-stage "blink" fix): the reply arrives on the channel-stream WS, the
  // turn end on the activity WS — cross-socket ordering is not guaranteed. A finished SENT turn
  // therefore HOLDS its placeholder (same runId key as the message it becomes) until the
  // committed message actually renders (committedRunIds) or the hook's deadline expires.
  it('holds a sent finished turn as a placeholder until its committed message renders', () => {
    const rows = buildPendingRows(new Map(), pendingMap({ a: [mkTurn({ done: true, sent: true, runId: 'R1', streamedText: 'the reply' })] }), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'R1', agentId: 'a' })
  })

  it('drops the held placeholder the frame its committed message renders (committedRunIds)', () => {
    const rows = buildPendingRows(
      new Map(),
      pendingMap({ a: [mkTurn({ done: true, sent: true, runId: 'R1', streamedText: 'the reply' })] }),
      'c',
      new Set(['R1']),
    )
    expect(rows).toEqual([])
  })

  it('drops a held placeholder whose commit deadline expired (reply will never land here)', () => {
    const rows = buildPendingRows(
      new Map(),
      pendingMap({ a: [mkTurn({ done: true, sent: true, runId: 'R1', streamedText: 'cross-channel send', commitExpired: true })] }),
      'c',
    )
    expect(rows).toEqual([])
  })

  it('renders a finished thought-only turn (has lines, not sent) as a placeholder', () => {
    const rows = buildPendingRows(new Map(), pendingMap({ a: [mkTurn({ done: true, sent: false, runId: 'R2', lines: [{ kind: 'tool', label: 'read' }] })] }), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'R2' })
  })

  it('skips a finished thought-only turn with no lines (nothing to show)', () => {
    const rows = buildPendingRows(new Map(), pendingMap({ a: [mkTurn({ done: true, sent: false, runId: 'R3', lines: [] })] }), 'c')
    expect(rows).toEqual([])
  })

  it('renders a muted turn as a paused notice, not a pending placeholder', () => {
    const rows = buildPendingRows(new Map(), pendingMap({ a: [mkTurn({ done: true, muted: true, startedAt: 7 })] }), 'c')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'paused', key: 'paused:a:7', agentId: 'a' })
  })

  it('orders pending placeholders chronologically by startedAt', () => {
    const rows = buildPendingRows(
      liveMap({ a: mkTurn({ runId: 'late', startedAt: 300, sent: true, streamedText: 'x' }) }),
      pendingMap({ b: [mkTurn({ done: true, runId: 'early', startedAt: 100, lines: [{ kind: 'text', label: 'x' }] })] }),
      'c',
    )
    expect(rows.map((r) => r.key)).toEqual(['early', 'late'])
  })

  // B7 (2026-05-28 D-RFS-2 incident) regression: a turn that did tool work AND produced a text
  // reply must NEVER render alongside its committed message (the duplicate-body bubble). The
  // guarantee was a blunt `sent` skip; with the commit hold it now rests on committedRunIds —
  // the committed message (keyed by the same runId) suppresses the placeholder in the SAME
  // items rebuild, and tryBind removes the turn from `pending` for runId-less messages one
  // frame later. Pin the suppressed shape so a future regression surfaces here.
  it('B7 regression: D-RFS-2 tool+text turn is suppressed once its message is committed', () => {
    const rows = buildPendingRows(
      new Map(),
      pendingMap({ a: [mkTurn({ done: true, sent: true, runId: 'R-drfs2', lines: [{ kind: 'tool', label: 'asked Nomik' }] })] }),
      'c',
      new Set(['R-drfs2']),
    )
    expect(rows).toEqual([])
  })

  it('B7 broken-shape: when the message runId never correlates, the placeholder renders — documents the residual race', () => {
    // The 2026-05-28 incident shape: the committed message couldn't be correlated by runId
    // (dropped/raced stamp), so committedRunIds can't suppress here and the row renders. The
    // remaining guards are OUTSIDE this pure function: tryBind FIFO-binds the turn out of
    // `pending` the frame the message lands, and the hook's commit deadline (commitExpired)
    // bounds a message that never lands. Worst case is one frame of overlap, not a permanent
    // duplicate.
    const rows = buildPendingRows(
      new Map(),
      pendingMap({ a: [mkTurn({ done: true, sent: true, runId: 'R-broken', lines: [{ kind: 'tool', label: 'asked Nomik' }] })] }),
      'c',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'pending', key: 'R-broken' })
  })
})
