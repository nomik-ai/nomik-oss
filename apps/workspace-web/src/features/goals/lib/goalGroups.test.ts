import { describe, it, expect } from 'vitest'
import { statusMeta, partitionGoals, formatUsdCents } from './goalGroups'
import type { Goal, GoalStatus } from '../api/types'

const g = (id: string, status: GoalStatus, updatedAt: string): Goal => ({
  id, parentGoalId: null, title: id, detail: null, status, charter: {},
  verdict: null, closedAt: null,
  createdByPrincipalId: null, createdAt: updatedAt, updatedAt,
})

describe('statusMeta', () => {
  it('maps each status to a label + badge + open flag', () => {
    expect(statusMeta('active')).toEqual({ label: 'Active', badge: 'success', open: true })
    expect(statusMeta('done').open).toBe(false)
    expect(statusMeta('abandoned').open).toBe(false)
    expect(statusMeta('blocked').badge).toBe('warning')
  })
})

describe('partitionGoals', () => {
  it('splits proposed (needs-your-OK) from open (active/blocked) from closed (done/abandoned)', () => {
    const { proposed, open, closed } = partitionGoals([
      g('a', 'done', '2026-06-01T00:00:00Z'),
      g('b', 'active', '2026-06-02T00:00:00Z'),
      g('c', 'abandoned', '2026-06-03T00:00:00Z'),
      g('d', 'proposed', '2026-06-04T00:00:00Z'),
    ])
    expect(proposed.map((x) => x.id)).toEqual(['d'])
    expect(open.map((x) => x.id)).toEqual(['b'])
    expect(closed.map((x) => x.id).sort()).toEqual(['a', 'c'])
  })

  it('orders open goals by status priority (active → blocked) then recency; proposed is its own lane', () => {
    const { proposed, open } = partitionGoals([
      g('blk', 'blocked', '2026-06-09T00:00:00Z'),
      g('prop', 'proposed', '2026-06-08T00:00:00Z'),
      g('act', 'active', '2026-06-01T00:00:00Z'),
    ])
    expect(open.map((x) => x.id)).toEqual(['act', 'blk'])
    expect(proposed.map((x) => x.id)).toEqual(['prop'])
  })

  it('orders closed goals by most-recent activity', () => {
    const { closed } = partitionGoals([
      g('old', 'done', '2026-06-01T00:00:00Z'),
      g('new', 'done', '2026-06-05T00:00:00Z'),
    ])
    expect(closed.map((x) => x.id)).toEqual(['new', 'old'])
  })

  it('excludes sub-goals — they belong on their parent’s HUB, not the home (no double-show)', () => {
    const sub: Goal = { ...g('child', 'active', '2026-06-10T00:00:00Z'), parentGoalId: 'parent' }
    const { open, closed } = partitionGoals([
      g('root-open', 'active', '2026-06-02T00:00:00Z'),
      g('root-closed', 'done', '2026-06-01T00:00:00Z'),
      sub,
    ])
    expect(open.map((x) => x.id)).toEqual(['root-open'])
    expect(closed.map((x) => x.id)).toEqual(['root-closed'])
  })

  it('empty in ⇒ empty partitions', () => {
    expect(partitionGoals([])).toEqual({ proposed: [], open: [], closed: [] })
  })
})

describe('formatUsdCents', () => {
  it('renders cents as $X.XX', () => {
    expect(formatUsdCents(0)).toBe('$0.00')
    expect(formatUsdCents(225)).toBe('$2.25')
    // locale-aware (en-US) currency formatting groups thousands — the prior `toFixed(2)` under-formatted.
    expect(formatUsdCents(150000)).toBe('$1,500.00')
  })
})
