import { describe, it, expect } from 'vitest'
import { readDeadline, withDeadline, deadlineView } from './goalDeadline'

const NOW = Date.parse('2026-06-09T12:00:00Z') // mid-day 2026-06-09

describe('readDeadline', () => {
  it('reads a valid ISO date, rejects anything else', () => {
    expect(readDeadline({ deadline: '2026-06-17' })).toBe('2026-06-17')
    expect(readDeadline({ deadline: 'soon' })).toBeNull()
    expect(readDeadline({ deadline: 1717977600 })).toBeNull()
    expect(readDeadline({})).toBeNull()
    expect(readDeadline(null)).toBeNull()
  })
})

describe('withDeadline', () => {
  it('sets a valid date and clears on null/invalid (no stale field)', () => {
    expect(withDeadline({ budgetUsd: 1500 }, '2026-06-17')).toEqual({ budgetUsd: 1500, deadline: '2026-06-17' })
    expect(withDeadline({ budgetUsd: 1500, deadline: '2026-06-17' }, null)).toEqual({ budgetUsd: 1500 })
    expect(withDeadline({ deadline: '2026-06-17' }, 'garbage')).toEqual({})
  })
})

describe('deadlineView', () => {
  it('counts whole days from the start of today, with graduated tone', () => {
    expect(deadlineView({ deadline: '2026-06-17' }, NOW)).toMatchObject({ daysLeft: 8, tone: 'ok', label: '8d left' })
    expect(deadlineView({ deadline: '2026-06-11' }, NOW)).toMatchObject({ daysLeft: 2, tone: 'warning', label: '2d left' })
    expect(deadlineView({ deadline: '2026-06-09' }, NOW)).toMatchObject({ daysLeft: 0, tone: 'warning', label: 'due today' })
    expect(deadlineView({ deadline: '2026-06-06' }, NOW)).toMatchObject({ daysLeft: -3, tone: 'over', label: '3d overdue' })
  })
  it('is the none state when unset', () => {
    expect(deadlineView({}, NOW)).toEqual({ deadline: null, daysLeft: null, tone: 'none', label: 'No deadline' })
  })
})
