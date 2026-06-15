import { describe, it, expect } from 'vitest'
import { aggregateContacts, formatUsd, tierShare } from './analyticsView'

const row = (tier: string, value: number) => ({ values: { tier, lifetime_value: value } })

describe('aggregateContacts', () => {
  it('rolls up count + value by tier, ordered free→pro→enterprise', () => {
    const a = aggregateContacts([row('pro', 5000), row('free', 0), row('enterprise', 100000), row('pro', 2500)])
    expect(a.total).toBe(4)
    expect(a.byTier.map((b) => b.tier)).toEqual(['free', 'pro', 'enterprise'])
    expect(a.byTier.find((b) => b.tier === 'pro')).toEqual({ tier: 'pro', count: 2, valueCents: 7500 })
    expect(a.totalValueCents).toBe(107500)
    expect(a.avgValueCents).toBe(Math.round(107500 / 4))
  })
  it('empty → zeros, no divide-by-zero', () => {
    expect(aggregateContacts([])).toEqual({ total: 0, byTier: [], totalValueCents: 0, avgValueCents: 0 })
  })
  it('tolerates missing/non-numeric value + unknown tier (sorted last)', () => {
    const a = aggregateContacts([row('mystery', NaN), { values: {} }])
    expect(a.totalValueCents).toBe(0)
    expect(a.byTier.map((b) => b.tier)).toEqual(['mystery', 'unknown'])
  })
})

describe('formatUsd', () => {
  it('cents → grouped USD', () => {
    expect(formatUsd(123456)).toBe('$1,234.56')
    expect(formatUsd(0)).toBe('$0.00')
  })
})

describe('tierShare', () => {
  it('is the count fraction, divide-by-zero safe', () => {
    expect(tierShare({ tier: 'pro', count: 3, valueCents: 0 }, 4)).toBeCloseTo(0.75)
    expect(tierShare({ tier: 'pro', count: 0, valueCents: 0 }, 0)).toBe(0)
  })
})
