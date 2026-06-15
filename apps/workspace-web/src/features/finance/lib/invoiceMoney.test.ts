import { describe, it, expect } from 'vitest'
import { toMinor, fromMinor, formatMoney, lineAmountMinor, taxAmountMinor, roundHalfAwayFromZero } from './invoiceMoney'

describe('invoiceMoney', () => {
  it('converts major ↔ minor units', () => {
    expect(toMinor(150)).toBe(15000)
    expect(toMinor(150.49)).toBe(15049)
    expect(toMinor(0.1)).toBe(10)
    expect(fromMinor(15000)).toBe(150)
  })

  it('rounds half away from zero (symmetric)', () => {
    expect(roundHalfAwayFromZero(0.5)).toBe(1)
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1)
    expect(roundHalfAwayFromZero(2.4)).toBe(2)
  })

  it('computes a line amount = unit price × quantity (minor units)', () => {
    expect(lineAmountMinor(15000, 10)).toBe(150000)
    expect(lineAmountMinor(5000, 2)).toBe(10000)
    expect(lineAmountMinor(3333, 1.5)).toBe(5000) // 4999.5 → 5000
  })

  it('computes tax = amount × rate% (minor units), mirroring the server', () => {
    expect(taxAmountMinor(150000, 20)).toBe(30000)
    expect(taxAmountMinor(10000, 20)).toBe(2000)
    expect(taxAmountMinor(99900, 0)).toBe(0)
  })

  it('formats minor units as a currency string', () => {
    expect(formatMoney(15000, 'EUR')).toMatch(/150/)
    expect(formatMoney(0, 'USD')).toMatch(/0/)
  })
})
