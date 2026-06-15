import { describe, it, expect } from 'vitest'
import { buildRows, type Row } from './messageGroups'
import type { ChatMessage, SystemEvent, SystemMessage } from '../types'

const base = new Date(2026, 4, 21, 12, 0, 0).getTime() // local noon, day-shift-safe
const ts = (ms: number) => new Date(base + ms).toISOString()

const mkMsg = (id: string, from: string, ms: number): ChatMessage => ({
  kind: 'chat', id, channelId: 'c', from, mentions: [], content: 'hi', timestamp: ts(ms),
})
const mkSys = (id: string, event: SystemEvent, actorId: string, ms: number): SystemMessage => ({
  kind: 'system', id, channelId: 'c', timestamp: ts(ms), event, actorId,
})

const messageRows = (rows: Row[]) => rows.filter((r): r is Extract<Row, { kind: 'message' }> => r.kind === 'message')

describe('buildRows', () => {
  it('returns nothing for empty input', () => {
    expect(buildRows([])).toEqual([])
  })

  it('opens with a day divider and groups same-author messages in the window', () => {
    const rows = buildRows([mkMsg('m1', 'a', 0), mkMsg('m2', 'a', 60_000)])
    expect(rows.map((r) => r.kind)).toEqual(['day', 'message', 'message'])
    const msgs = messageRows(rows)
    expect(msgs[0].groupHead).toBe(true)
    expect(msgs[1].groupHead).toBe(false)
  })

  it('emits a divider per calendar day', () => {
    const dayA = new Date(2026, 4, 20, 12, 0, 0).toISOString()
    const dayB = new Date(2026, 4, 21, 12, 0, 0).toISOString()
    const rows = buildRows([
      { kind: 'chat', id: 'm1', channelId: 'c', from: 'a', mentions: [], content: 'x', timestamp: dayA },
      { kind: 'chat', id: 'm2', channelId: 'c', from: 'a', mentions: [], content: 'y', timestamp: dayB },
    ])
    expect(rows.filter((r) => r.kind === 'day')).toHaveLength(2)
  })

  it('breaks author grouping after a root that owns a thread chip', () => {
    // The thread chip is rendered inside MessageRow (not as a sibling row), so buildRows still
    // emits two `message` rows — but the second one starts a new author group so the avatar
    // re-renders above its content (visual separation between the root's thread + the next post).
    const root: ChatMessage = { ...mkMsg('r1', 'a', 0), threadSummary: { rootId: 'r1', replyCount: 2, replyUsers: ['b', 'c'] } }
    const rows = buildRows([root, mkMsg('m2', 'a', 60_000)])
    expect(rows.map((r) => r.kind)).toEqual(['day', 'message', 'message'])
    expect(messageRows(rows)[1].groupHead).toBe(true)
  })

  it('excludes in-thread replies from the main list but keeps broadcast refs', () => {
    const reply: ChatMessage = { ...mkMsg('rep', 'b', 1_000), threadRootId: 'r1' }
    const bcast: ChatMessage = { ...mkMsg('bc', 'b', 2_000), threadRootId: 'r1', broadcast: true }
    const rows = buildRows([mkMsg('r1', 'a', 0), reply, bcast])
    const ids = messageRows(rows).map((r) => r.msg.id)
    expect(ids).toContain('r1') // root
    expect(ids).toContain('bc') // broadcast ref surfaces in the channel
    expect(ids).not.toContain('rep') // a normal in-thread reply does not
  })

  // ── ordering: seq is authoritative + the comparator is transitive ───────────────────────────
  it('orders committed rows by seq even when timestamps disagree, stable regardless of input order', () => {
    // Agent reply (seq 2) carries an EARLIER host-clock timestamp than the human post (seq 1) it
    // answers — classic host vs agent-container drift. seq wins: m1 before m2. The seq-less optimistic
    // row is newest and lands last. Crucially the result is identical for any input permutation (the
    // old non-transitive comparator could produce different orders depending on input order).
    const m1: ChatMessage = { ...mkMsg('m1', 'a', 5_000), seq: 1 }
    const m2: ChatMessage = { ...mkMsg('m2', 'b', 0), seq: 2 } // earlier t, later seq
    const optimistic = mkMsg('opt', 'a', 9_000) // seq-less, newest wall-clock
    const order = (input: ChatMessage[]) => messageRows(buildRows(input)).map((r) => r.msg.id)
    expect(order([m1, m2, optimistic])).toEqual(['m1', 'm2', 'opt'])
    expect(order([optimistic, m2, m1])).toEqual(['m1', 'm2', 'opt'])
    expect(order([m2, optimistic, m1])).toEqual(['m1', 'm2', 'opt'])
  })

  // ── one-row-per-id invariant (duplicate React-key guard) ────────────────────────────────────
  it('collapses a duplicated message id to a single row, last-wins', () => {
    // Several async writers feed the one query cache buildRows reads (live WS append, optimistic
    // reconcile, history prepend, full server-page replace). A duplicate id slipping through any of
    // them must not render twice — the virtualizer keys on id and two children with one key is
    // unsupported. Last-wins so the freshest/most-reconciled copy is the one kept.
    const first = mkMsg('dup', 'a', 0)
    const second: ChatMessage = { ...mkMsg('dup', 'a', 0), content: 'edited' }
    const rows = messageRows(buildRows([first, second, mkMsg('m2', 'b', 60_000)]))
    expect(rows.map((r) => r.msg.id)).toEqual(['dup', 'm2']) // one 'dup' row, not two
    expect(rows[0].msg.content).toBe('edited') // last-wins
  })

  it('dedupes across chat and system rows that share an id', () => {
    const rows = buildRows([mkMsg('x', 'a', 0), mkSys('x', 'member_added', 'oracle', 1_000)])
    expect(rows.filter((r) => r.kind === 'message' || r.kind === 'system')).toHaveLength(1)
  })

  // ── system rows (CHANNEL-SYSTEM-MESSAGES.md) ────────────────────────────────────────────────
  it('emits a system row variant for channel-mutation events', () => {
    const rows = buildRows([mkSys('s1', 'member_added', 'oracle', 30_000)])
    expect(rows.map((r) => r.kind)).toEqual(['day', 'system'])
  })

  it('a system row between two same-author chats breaks grouping', () => {
    const rows = buildRows(
      [mkMsg('m1', 'a', 0), mkSys('s1', 'member_added', 'oracle', 30_000), mkMsg('m2', 'a', 60_000)],
    )
    expect(rows.map((r) => r.kind)).toEqual(['day', 'message', 'system', 'message'])
    const msgs = messageRows(rows)
    expect(msgs[0].groupHead).toBe(true)
    expect(msgs[1].groupHead).toBe(true) // interjecting system row resets author grouping
  })

  // ── renderer dispatch invariant ─────────────────────────────────────────────────────────────
  // The four-deep failure root cause was a malformed system row passed to MessageRow which then
  // crashed reading `from`/`content`. This test pins the invariant at the dispatch boundary:
  // `buildRows` MUST NEVER route a SystemMessage to the `message` row variant. Producer of that
  // invariant is the partition in `buildRows`; if anyone refactors and lets a system row through,
  // this test fires before the FE ships.
  it('never routes a SystemMessage into the `message` row variant (MessageRow crash guard)', () => {
    const mixed = [
      mkSys('s1', 'channel_created', 'oracle', 0),
      mkMsg('m1', 'a', 1_000),
      mkSys('s2', 'member_added', 'oracle', 2_000),
      mkMsg('m2', 'b', 3_000),
      mkSys('s3', 'title_changed', 'oracle', 4_000),
      mkSys('s4', 'archived', 'oracle', 5_000),
      mkSys('s5', 'mention_pulled_in', 'oracle', 6_000),
    ]
    const rows = buildRows(mixed)
    for (const r of rows) {
      if (r.kind === 'message') {
        // The message-row variant is typed `ChatMessage` so this access is structurally guaranteed,
        // but assert at runtime to catch a future refactor that erodes the type.
        expect(r.msg.kind === undefined || r.msg.kind === 'chat').toBe(true)
        expect(typeof r.msg.from).toBe('string')
        expect(typeof r.msg.content).toBe('string')
      }
      if (r.kind === 'system') {
        // Symmetric assertion — a SystemMessage row must not silently smuggle chat fields.
        expect(r.msg.kind).toBe('system')
        expect(typeof r.msg.actorId).toBe('string')
        expect((r.msg as unknown as { from?: unknown }).from).toBeUndefined()
        expect((r.msg as unknown as { content?: unknown }).content).toBeUndefined()
      }
    }
    // And the row counts match what we put in: 2 chat → 2 message rows, 5 system → 5 system rows.
    expect(rows.filter((r) => r.kind === 'message')).toHaveLength(2)
    expect(rows.filter((r) => r.kind === 'system')).toHaveLength(5)
  })
})
