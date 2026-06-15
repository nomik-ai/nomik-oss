import { describe, it, expect } from 'vitest'
import { budgetView, deadlineView, breachBanner } from './boundaryView'
import type { BoundaryState } from '../api/types'

const state = (over: Partial<BoundaryState> = {}): BoundaryState => ({ budget: null, deadline: null, breached: false, ...over })

describe('budgetView', () => {
  it('formats spend/limit + tone by state', () => {
    expect(budgetView(state({ budget: { limitUsdCents: 400, spentUsdCents: 350, remainingUsdCents: 50, pct: 88, state: 'soft' } })))
      .toEqual({ label: '$3.50 / $4.00 (88%)', tone: 'warning', pct: 88 })
    expect(budgetView(state({ budget: { limitUsdCents: 200, spentUsdCents: 300, remainingUsdCents: -100, pct: 150, state: 'breach' } }))!.tone).toBe('negative')
    expect(budgetView(state({ budget: { limitUsdCents: 1000, spentUsdCents: 100, remainingUsdCents: 900, pct: 10, state: 'ok' } }))!.tone).toBe('positive')
  })
  it('caps the meter pct at 100 even when over budget', () => {
    expect(budgetView(state({ budget: { limitUsdCents: 200, spentUsdCents: 300, remainingUsdCents: -100, pct: 150, state: 'breach' } }))!.pct).toBe(100)
  })
  it('returns null with no budget', () => {
    expect(budgetView(state())).toBeNull()
    expect(budgetView(null)).toBeNull()
  })
})

describe('deadlineView', () => {
  it('labels overdue / due-soon / future', () => {
    expect(deadlineView(state({ deadline: { at: 'x', state: 'overdue', hoursRemaining: -6 } }))).toEqual({ label: 'Overdue', tone: 'negative' })
    expect(deadlineView(state({ deadline: { at: 'x', state: 'due_soon', hoursRemaining: 6 } }))).toEqual({ label: 'Due in 6h', tone: 'warning' })
    expect(deadlineView(state({ deadline: { at: 'x', state: 'ok', hoursRemaining: 72 } }))).toEqual({ label: 'Due in 3d', tone: 'neutral' })
  })
  it('returns null with no deadline', () => {
    expect(deadlineView(state())).toBeNull()
  })
})

describe('breachBanner', () => {
  it('returns the pause-and-ask line only when breached', () => {
    expect(breachBanner(state())).toBeNull()
    expect(breachBanner(state({ breached: true, budget: { limitUsdCents: 200, spentUsdCents: 300, remainingUsdCents: -100, pct: 150, state: 'breach' } })))
      .toBe('Over budget — pause and ask: extend or stop?')
    expect(breachBanner(state({ breached: true, deadline: { at: 'x', state: 'overdue', hoursRemaining: -1 } })))
      .toBe('Past deadline — pause and ask: extend or stop?')
    expect(breachBanner(state({ breached: true, budget: { limitUsdCents: 200, spentUsdCents: 300, remainingUsdCents: -100, pct: 150, state: 'breach' }, deadline: { at: 'x', state: 'overdue', hoursRemaining: -1 } })))
      .toBe('Over budget and past deadline — pause and ask: extend or stop?')
  })
})
