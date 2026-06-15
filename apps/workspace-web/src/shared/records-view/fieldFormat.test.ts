// records-plane B2 · U1 gate — the field-type formatter truth table (RECORDS-PLANE-SPEC §3.1). Pure, no
// DOM. Pins the canonical read string for every SemanticFieldType + the deterministic date/duration
// formatters. This is the SINGLE formatter the Records browser and the CRM/Finance/Support suite modules
// share (their `formatCell` re-exports `formatFieldValue`), so this truth table covers all of them.
import { describe, it, expect } from 'vitest'
import {
  EMPTY,
  formatFieldValue,
  rowCurrency,
  formatDate,
  formatDateTime,
  formatDuration,
  isNumericType,
  isSafeHref,
  type SemanticFieldType,
} from './fieldFormat'

describe('formatFieldValue — empty handling (false/0 are NOT empty)', () => {
  it('null / undefined / "" render as the em-dash placeholder', () => {
    for (const v of [null, undefined, '']) expect(formatFieldValue(v, 'text')).toBe(EMPTY)
  })
  it('a 0 number and a false checkbox are real values, not empty', () => {
    expect(formatFieldValue(0, 'number')).toBe('0')
    expect(formatFieldValue(false, 'checkbox')).toBe('No')
  })
})

describe('formatFieldValue — number family', () => {
  it('currency: integer minor units → USD by default', () => {
    expect(formatFieldValue(12345, 'currency')).toBe('$123.45')
    expect(formatFieldValue(0, 'currency')).toBe('$0.00')
    expect(formatFieldValue(-5000, 'currency')).toBe('-$50.00')
    expect(formatFieldValue('99', 'currency')).toBe('$0.99') // coerces numeric strings
    expect(formatFieldValue('nope', 'currency')).toBe(EMPTY) // non-numeric → placeholder
  })
  it('currency: formats in the record\'s OWN currency when supplied (the EUR-shows-as-$ fix)', () => {
    expect(formatFieldValue(1710000, 'currency', { currency: 'EUR' })).toBe('€17,100.00')
    expect(formatFieldValue(400000, 'currency', { currency: 'GBP' })).toBe('£4,000.00')
    // a malformed/unknown ISO code degrades gracefully — never throws the cell
    expect(formatFieldValue(12345, 'currency', { currency: 'NOTACODE' })).toBe('123.45 NOTACODE')
  })
  it('number: grouped en-US', () => {
    expect(formatFieldValue(1234567, 'number')).toBe('1,234,567')
  })
  it('percent / rating', () => {
    expect(formatFieldValue(42, 'percent')).toBe('42%')
    expect(formatFieldValue(3, 'rating')).toBe('3')
  })
})

describe('formatDuration — seconds → compact units', () => {
  it('drops zero leading units; 0 → 0s; negative → placeholder', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(65)).toBe('1m 5s')
    expect(formatDuration(3600)).toBe('1h')
    expect(formatDuration(3661)).toBe('1h 1m 1s')
    expect(formatDuration(7325)).toBe('2h 2m 5s')
    expect(formatDuration(-1)).toBe(EMPTY)
  })
  it('is reachable through formatFieldValue', () => {
    expect(formatFieldValue(90, 'duration')).toBe('1m 30s')
  })
})

describe('formatDate (UTC-pinned, no day shift) / formatDateTime (viewer-tz instant)', () => {
  it('YYYY-MM-DD → localized date, no TZ shift (default en-US active locale)', () => {
    expect(formatDate('2026-01-05')).toBe('Jan 5, 2026')
    expect(formatDate('2026-12-31')).toBe('Dec 31, 2026')
    expect(formatDate('not-a-date')).toBe('not-a-date') // passthrough on no match
  })
  it('ISO datetime → an instant in the viewer tz (default UTC); the +02:00 offset is now honored', () => {
    expect(formatDateTime('2026-01-05T14:30:00Z')).toBe('Jan 5, 2026, 2:30 PM')
    expect(formatDateTime('2026-06-08T09:05:00+02:00')).toBe('Jun 8, 2026, 7:05 AM') // 07:05 UTC
  })
})

describe('formatFieldValue — selects & text', () => {
  it('single_select capitalizes', () => {
    expect(formatFieldValue('pro', 'single_select')).toBe('Pro')
    expect(formatFieldValue('enterprise', 'single_select')).toBe('Enterprise')
  })
  it('multi_select joins capitalized members; empty array → placeholder', () => {
    expect(formatFieldValue(['ar', 'collections'], 'multi_select')).toBe('Ar, Collections')
    expect(formatFieldValue([], 'multi_select')).toBe(EMPTY)
  })
  it('text-ish types pass the string through', () => {
    for (const t of ['text', 'long_text', 'email', 'url', 'phone'] as SemanticFieldType[]) {
      expect(formatFieldValue('a@b.co', t)).toBe('a@b.co')
    }
  })
  it('checkbox → Yes / No', () => {
    expect(formatFieldValue(true, 'checkbox')).toBe('Yes')
    expect(formatFieldValue(false, 'checkbox')).toBe('No')
  })
})

describe('rowCurrency — the per-row money currency source', () => {
  it('reads + upper-cases the row\'s `currency` field; absent → undefined', () => {
    expect(rowCurrency({ currency: 'eur' })).toBe('EUR')
    expect(rowCurrency({ currency: 'USD', total: 1 })).toBe('USD')
    expect(rowCurrency({ total: 1 })).toBeUndefined()
    expect(rowCurrency({ currency: '' })).toBeUndefined()
    expect(rowCurrency(undefined)).toBeUndefined()
  })
})

describe('isNumericType', () => {
  it('flags the right-aligned number family', () => {
    for (const t of ['number', 'currency', 'percent', 'rating', 'duration'] as SemanticFieldType[]) {
      expect(isNumericType(t), t).toBe(true)
    }
    for (const t of ['text', 'date', 'checkbox', 'single_select', 'multi_select', 'email'] as SemanticFieldType[]) {
      expect(isNumericType(t), t).toBe(false)
    }
  })
})

// Stored-XSS guard for the `url` cell: agent/email-sweep-authored values are untrusted, so only an
// allowlisted scheme may become a clickable <a href>. (SOTA-GAP-AUDIT T0-1.)
describe('isSafeHref — url-cell scheme allowlist', () => {
  it('allows http(s) / mailto / tel / relative / anchor (incl. hyphens & query)', () => {
    for (const v of ['https://my-site.com/x?a=1', 'http://x.io', 'mailto:a@b.co', 'tel:+15551234', '/records/1', '#top', '  https://x.io  ']) {
      expect(isSafeHref(v), v).toBe(true)
    }
  })
  it('rejects dangerous schemes and scheme-less junk', () => {
    for (const v of ['javascript:alert(1)', 'JavaScript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:msgbox', 'acme.com', '']) {
      expect(isSafeHref(v), v).toBe(false)
    }
  })
})
