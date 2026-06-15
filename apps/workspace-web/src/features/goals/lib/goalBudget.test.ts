import { describe, it, expect } from 'vitest'
import { readBudgetUsd, budgetView, withBudget } from './goalBudget'

describe('readBudgetUsd', () => {
  it('reads a positive number, rejects everything else', () => {
    expect(readBudgetUsd({ budgetUsd: 1500 })).toBe(1500)
    expect(readBudgetUsd({ budgetUsd: 0 })).toBeNull()
    expect(readBudgetUsd({ budgetUsd: -5 })).toBeNull()
    expect(readBudgetUsd({ budgetUsd: '1500' })).toBeNull()
    expect(readBudgetUsd({})).toBeNull()
    expect(readBudgetUsd(null)).toBeNull()
  })
})

describe('budgetView', () => {
  it('no budget → tone none, ratio null, spend still reported', () => {
    const v = budgetView({}, 4200)
    expect(v).toEqual({ budgetUsd: null, spentUsd: 42, ratio: null, tone: 'none' })
  })
  it('graduates ok → warning (≥80%) → over (≥100%)', () => {
    expect(budgetView({ budgetUsd: 100 }, 5000).tone).toBe('ok')       // $50 / $100
    expect(budgetView({ budgetUsd: 100 }, 8000).tone).toBe('warning')  // $80 / $100
    expect(budgetView({ budgetUsd: 100 }, 12000).tone).toBe('over')    // $120 / $100
    expect(budgetView({ budgetUsd: 100 }, 10000).tone).toBe('over')    // exactly at cap = over
  })
  it('computes the ratio in USD from cents', () => {
    expect(budgetView({ budgetUsd: 200 }, 5000).ratio).toBe(0.25)
  })
})

describe('withBudget', () => {
  it('sets a positive budget, preserves other charter keys', () => {
    expect(withBudget({ objective: 'ship' }, 1500)).toEqual({ objective: 'ship', budgetUsd: 1500 })
  })
  it('removes the key when cleared (null / non-positive) — no stale field', () => {
    expect(withBudget({ objective: 'ship', budgetUsd: 1500 }, null)).toEqual({ objective: 'ship' })
    expect(withBudget({ budgetUsd: 1500 }, 0)).toEqual({})
  })
})
