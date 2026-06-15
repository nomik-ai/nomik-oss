// Gate: records-plane B2 · U1 inline-edit coercion. The WRITE-path truth table — every coercion the
// server then validates against. Run: pnpm exec vitest run src/features/records/lib/fieldEdit.test.ts
import { describe, it, expect } from 'vitest'
import { toEditorString, fromEditorString, isInlineEditable, toSelectionArray, sameSelection, formatJsonForEdit, parseJsonInput } from './fieldEdit'

describe('toEditorString', () => {
  it('empty/absent → empty string for every type', () => {
    for (const v of [null, undefined]) {
      expect(toEditorString(v, 'text')).toBe('')
      expect(toEditorString(v, 'currency')).toBe('')
      expect(toEditorString(v, 'date')).toBe('')
    }
  })
  it('currency renders stored minor units as dollars', () => {
    expect(toEditorString(1_200_000, 'currency')).toBe('12000')
    expect(toEditorString(12_345, 'currency')).toBe('123.45')
    expect(toEditorString(0, 'currency')).toBe('0')
  })
  it('datetime collapses an ISO instant to the datetime-local shape', () => {
    expect(toEditorString('2026-06-09T14:30:00Z', 'datetime')).toBe('2026-06-09T14:30')
    expect(toEditorString('2026-06-09 14:30:00+00', 'datetime')).toBe('2026-06-09T14:30')
  })
  it('passes scalar/text/date/select straight through', () => {
    expect(toEditorString('Acme', 'text')).toBe('Acme')
    expect(toEditorString('2026-06-18', 'date')).toBe('2026-06-18')
    expect(toEditorString('pro', 'single_select')).toBe('pro')
    expect(toEditorString(42, 'number')).toBe('42')
    expect(toEditorString(3, 'rating')).toBe('3')
  })
})

describe('fromEditorString', () => {
  it('empty input clears the field (undefined → key dropped on merge)', () => {
    expect(fromEditorString('', 'text')).toEqual({ ok: true, value: undefined })
    expect(fromEditorString('   ', 'currency')).toEqual({ ok: true, value: undefined })
  })
  it('currency dollars → integer minor units (round, no float drift)', () => {
    expect(fromEditorString('12000', 'currency')).toEqual({ ok: true, value: 1_200_000 })
    expect(fromEditorString('123.45', 'currency')).toEqual({ ok: true, value: 12_345 })
    expect(fromEditorString('0.1', 'currency')).toEqual({ ok: true, value: 10 })
  })
  it('rating/duration round to integers; number/percent keep precision', () => {
    expect(fromEditorString('4.6', 'rating')).toEqual({ ok: true, value: 5 })
    expect(fromEditorString('90.5', 'duration')).toEqual({ ok: true, value: 91 })
    expect(fromEditorString('12.5', 'number')).toEqual({ ok: true, value: 12.5 })
    expect(fromEditorString('33.3', 'percent')).toEqual({ ok: true, value: 33.3 })
  })
  it('rejects non-numeric input for number families', () => {
    expect(fromEditorString('abc', 'number')).toEqual({ ok: false, error: 'Enter a number' })
    expect(fromEditorString('$12', 'currency')).toEqual({ ok: false, error: 'Enter a number' })
  })
  it('datetime-local → RFC-3339; rejects garbage', () => {
    const r = fromEditorString('2026-06-09T14:30', 'datetime')
    expect(r.ok).toBe(true)
    if (r.ok) expect(String(r.value)).toMatch(/^2026-06-09T\d{2}:\d{2}:\d{2}/)
    expect(fromEditorString('not-a-date', 'datetime').ok).toBe(false)
  })
  it('text/date/select pass through trimmed', () => {
    expect(fromEditorString('  Acme  ', 'text')).toEqual({ ok: true, value: 'Acme' })
    expect(fromEditorString('2026-06-18', 'date')).toEqual({ ok: true, value: '2026-06-18' })
    expect(fromEditorString('pro', 'single_select')).toEqual({ ok: true, value: 'pro' })
  })
  it('round-trips currency through both directions', () => {
    for (const cents of [0, 10, 12_345, 1_200_000, 6_500_000]) {
      const s = toEditorString(cents, 'currency')
      expect(fromEditorString(s, 'currency')).toEqual({ ok: true, value: cents })
    }
  })
})

describe('isInlineEditable', () => {
  it('every scalar AND multi_select (U2 chip popover) has a cell editor', () => {
    for (const t of ['text', 'currency', 'date', 'datetime', 'single_select', 'checkbox', 'rating', 'multi_select'] as const) {
      expect(isInlineEditable(t)).toBe(true)
    }
  })
  it('computed + rich/binary types have no cell editor', () => {
    for (const t of ['relation', 'rollup', 'formula', 'rich_text', 'file', 'json'] as const) {
      expect(isInlineEditable(t)).toBe(false)
    }
  })
})

describe('toSelectionArray', () => {
  it('normalizes array / null / bare string and drops empties', () => {
    expect(toSelectionArray(['a', 'b'])).toEqual(['a', 'b'])
    expect(toSelectionArray(null)).toEqual([])
    expect(toSelectionArray(undefined)).toEqual([])
    expect(toSelectionArray('')).toEqual([])
    expect(toSelectionArray('solo')).toEqual(['solo'])     // legacy single value tolerated
    expect(toSelectionArray(['a', '', 'b'])).toEqual(['a', 'b'])
    expect(toSelectionArray([1, 2])).toEqual(['1', '2'])   // coerced to strings
  })
})

describe('sameSelection', () => {
  it('is order-insensitive membership equality (skips a no-op write)', () => {
    expect(sameSelection(['a', 'b'], ['b', 'a'])).toBe(true)
    expect(sameSelection([], [])).toBe(true)
    expect(sameSelection(['a'], ['a', 'b'])).toBe(false)
    expect(sameSelection(['a', 'c'], ['a', 'b'])).toBe(false)
  })
})

describe('json edit (round-trip; stores PARSED structure, never a raw string)', () => {
  it('formats stored structure as pretty JSON; absent → empty', () => {
    expect(formatJsonForEdit({ a: 1 })).toBe('{\n  "a": 1\n}')
    expect(formatJsonForEdit([1, 2])).toBe('[\n  1,\n  2\n]')
    expect(formatJsonForEdit(null)).toBe('')
    expect(formatJsonForEdit(undefined)).toBe('')
    expect(formatJsonForEdit('')).toBe('')
  })
  it('parses input back to structure (object/array/scalar), clears on empty, rejects garbage', () => {
    expect(parseJsonInput('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseJsonInput('[1,2]')).toEqual({ ok: true, value: [1, 2] })
    expect(parseJsonInput('42')).toEqual({ ok: true, value: 42 })
    expect(parseJsonInput('  ')).toEqual({ ok: true, value: undefined })
    expect(parseJsonInput('{bad}')).toEqual({ ok: false, error: 'Invalid JSON' })
  })
  it('round-trips a structured value through both directions', () => {
    const v = { tier: 'pro', tags: ['a', 'b'], meta: { n: 3 } }
    const r = parseJsonInput(formatJsonForEdit(v))
    expect(r).toEqual({ ok: true, value: v })
  })
})
