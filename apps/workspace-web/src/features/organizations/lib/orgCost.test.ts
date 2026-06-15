import { describe, it, expect } from 'vitest'
import { formatCents, withShare } from './orgCost'
import type { OrgWorkspaceCost } from '../api/types'

const ws = (id: string, costUsdCents: number): OrgWorkspaceCost => ({
  workspaceId: id, workspaceName: id, costUsdCents, tokensIn: 0, tokensOut: 0,
})

describe('formatCents', () => {
  it('renders cents as grouped USD', () => {
    expect(formatCents(0)).toBe('$0.00')
    expect(formatCents(150)).toBe('$1.50')
    expect(formatCents(123456)).toBe('$1,234.56')
  })
  it('tolerates non-finite → $0.00', () => {
    expect(formatCents(NaN)).toBe('$0.00')
  })
})

describe('withShare', () => {
  it('stamps each workspace’s share of the org total', () => {
    const bars = withShare([ws('a', 150), ws('b', 50)], 200)
    expect(bars[0].pct).toBeCloseTo(0.75)
    expect(bars[1].pct).toBeCloseTo(0.25)
  })
  it('avoids divide-by-zero when the total is 0', () => {
    expect(withShare([ws('a', 0)], 0)[0].pct).toBe(0)
  })
  it('preserves the workspace fields', () => {
    const bars = withShare([ws('a', 100)], 100)
    expect(bars[0]).toMatchObject({ workspaceId: 'a', costUsdCents: 100 })
  })
})
