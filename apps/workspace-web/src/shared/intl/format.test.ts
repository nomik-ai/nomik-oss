import { describe, it, expect } from 'vitest'
import {
  formatCurrencyMinor,
  formatNumber,
  formatPercent,
  formatDateOnly,
  formatInstant,
  formatRelative,
  EMPTY,
} from './format'
import type { FormatContext } from './types'

const en: FormatContext = { locale: 'en-US', timezone: 'America/New_York' }
const de: FormatContext = { locale: 'de-DE', timezone: 'Europe/Berlin' }
const jp: FormatContext = { locale: 'ja-JP', timezone: 'Asia/Tokyo' }

describe('formatCurrencyMinor — minor-unit divisor derived from Intl (no currency table)', () => {
  it('USD/EUR are 2-decimal (÷100)', () => {
    expect(formatCurrencyMinor(123456, 'USD', en)).toMatch(/1,234\.56/)
    expect(formatCurrencyMinor(123456, 'USD', en)).toContain('$')
    // de-DE: comma decimal, dot grouping, € — proves the locale shapes the number, not the currency.
    expect(formatCurrencyMinor(123456, 'EUR', de)).toMatch(/1\.234,56/)
    expect(formatCurrencyMinor(123456, 'EUR', de)).toContain('€')
  })

  it('JPY is 0-decimal — the integer is NOT divided by 100', () => {
    const out = formatCurrencyMinor(123456, 'JPY', en)
    expect(out).toMatch(/123,456/) // 123456, not 1,234.56
    expect(out).not.toMatch(/\d[.,]\d\d(?!\d)/) // no 2-decimal fraction
  })

  it('BHD is 3-decimal (÷1000)', () => {
    expect(formatCurrencyMinor(1234567, 'BHD', en)).toMatch(/1,234\.567/)
  })

  it('a USD amount renders as USD for every viewer — only the number formatting differs (no conversion)', () => {
    expect(formatCurrencyMinor(500, 'USD', en)).toMatch(/\$5\.00/)
    expect(formatCurrencyMinor(500, 'USD', de)).toMatch(/5,00/) // 5,00 $ — still 5 dollars
  })

  it('non-finite → EMPTY; unknown code degrades without throwing', () => {
    expect(formatCurrencyMinor(NaN, 'USD', en)).toBe(EMPTY)
    expect(() => formatCurrencyMinor(100, 'ZZZ', en)).not.toThrow()
  })
})

describe('formatNumber / formatPercent', () => {
  it('groups per locale', () => {
    expect(formatNumber(1234567.89, en)).toBe('1,234,567.89')
    expect(formatNumber(1234567.89, de)).toBe('1.234.567,89')
  })
  it('percent value is 0..100', () => {
    expect(formatPercent(42, en)).toBe('42%')
  })
})

describe('formatDateOnly — UTC-pinned, no off-by-one across timezones (D-LOC-2)', () => {
  it('renders the stored calendar day regardless of viewer timezone', () => {
    const plus14: FormatContext = { locale: 'en-US', timezone: 'Pacific/Kiritimati' } // UTC+14
    const minus11: FormatContext = { locale: 'en-US', timezone: 'Pacific/Pago_Pago' } // UTC-11
    // 2026-01-01 must read as Jan 1 in BOTH extreme zones — never Dec 31 or Jan 2.
    expect(formatDateOnly('2026-01-01', plus14)).toMatch(/Jan 1, 2026/)
    expect(formatDateOnly('2026-01-01', minus11)).toMatch(/Jan 1, 2026/)
  })
  it('reorders per locale', () => {
    expect(formatDateOnly('2026-06-13', de)).toMatch(/13\.06\.2026/)
  })
  it('passes through an unparseable value', () => {
    expect(formatDateOnly('not-a-date', en)).toBe('not-a-date')
  })
})

describe('formatInstant — rendered in the viewer timezone', () => {
  it('shifts the same instant into the chosen zone', () => {
    const iso = '2026-06-13T23:30:00Z'
    const tokyo = formatInstant(iso, jp) // → Jun 14, 08:30
    const ny = formatInstant(iso, en) // → Jun 13, 7:30 PM
    expect(tokyo).not.toBe(ny)
    expect(tokyo).toMatch(/14/)
    expect(ny).toMatch(/13/)
  })
})

describe('formatRelative', () => {
  it('picks the coarsest unit', () => {
    const now = new Date('2026-06-13T12:00:00Z')
    expect(formatRelative(new Date('2026-06-10T12:00:00Z'), now, en)).toBe('3 days ago')
    expect(formatRelative(new Date('2026-06-13T14:00:00Z'), now, en)).toBe('in 2 hours')
    expect(formatRelative('2026-06-13T12:00:00Z', now, en)).toMatch(/now|second/)
  })
})
