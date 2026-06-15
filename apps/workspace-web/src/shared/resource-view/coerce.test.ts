// Gate: resource-view kit inline-edit coercion. The WRITE-path truth table — pinned identical to the
// records browser's fieldEdit.ts so the two stay in lockstep until they converge.
// Run: pnpm exec vitest run src/shared/resource-view/coerce.test.ts
import { describe, it, expect } from 'vitest'
import { toEditorString, fromEditorString, isInlineEditable, toSelectionArray, sameSelection, formatJsonForEdit, parseJsonInput } from './coerce'

describe('toEditorString', () => {
  it('empty/absent → empty string', () => {
    for (const v of [null, undefined]) {
      expect(toEditorString(v, 'text')).toBe('')
      expect(toEditorString(v, 'currency')).toBe('')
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
  it('passes scalar/text/select straight through', () => {
    expect(toEditorString('Acme', 'text')).toBe('Acme')
    expect(toEditorString('pro', 'single_select')).toBe('pro')
    expect(toEditorString(42, 'number')).toBe('42')
  })
})

describe('fromEditorString', () => {
  it('empty clears the field (undefined)', () => {
    expect(fromEditorString('', 'text')).toEqual({ ok: true, value: undefined })
    expect(fromEditorString('   ', 'number')).toEqual({ ok: true, value: undefined })
  })
  it('currency dollars → integer minor units', () => {
    expect(fromEditorString('123.45', 'currency')).toEqual({ ok: true, value: 12_345 })
    expect(fromEditorString('120', 'currency')).toEqual({ ok: true, value: 12_000 })
  })
  it('rating/duration round to integers; number/percent keep precision', () => {
    expect(fromEditorString('3.7', 'rating')).toEqual({ ok: true, value: 4 })
    expect(fromEditorString('90.5', 'duration')).toEqual({ ok: true, value: 91 })
    expect(fromEditorString('3.14', 'number')).toEqual({ ok: true, value: 3.14 })
    expect(fromEditorString('42.5', 'percent')).toEqual({ ok: true, value: 42.5 })
  })
  it('rejects non-numbers on numeric types', () => {
    expect(fromEditorString('abc', 'number')).toEqual({ ok: false, error: 'Enter a number' })
  })
  it('datetime-local → ISO instant; rejects garbage', () => {
    const r = fromEditorString('2026-06-09T14:30', 'datetime')
    expect(r.ok).toBe(true)
    if (r.ok) expect(String(r.value)).toMatch(/^2026-06-09T/)
    expect(fromEditorString('not-a-date', 'datetime')).toEqual({ ok: false, error: 'Invalid date/time' })
  })
  it('text/email/url/select pass the trimmed string', () => {
    expect(fromEditorString('  hi  ', 'text')).toEqual({ ok: true, value: 'hi' })
    expect(fromEditorString('a@b.co', 'email')).toEqual({ ok: true, value: 'a@b.co' })
  })
})

describe('isInlineEditable', () => {
  it('plain types are editable; computed/rich/binary are not', () => {
    for (const t of ['text', 'number', 'currency', 'date', 'datetime', 'single_select', 'multi_select', 'checkbox', 'email', 'url', 'phone'] as const) {
      expect(isInlineEditable(t)).toBe(true)
    }
    for (const t of ['relation', 'rollup', 'formula', 'rich_text', 'file', 'json'] as const) {
      expect(isInlineEditable(t)).toBe(false)
    }
  })
})

describe('multi_select helpers', () => {
  it('toSelectionArray tolerates null/string/array', () => {
    expect(toSelectionArray(null)).toEqual([])
    expect(toSelectionArray('')).toEqual([])
    expect(toSelectionArray('a')).toEqual(['a'])
    expect(toSelectionArray(['a', 'b', ''])).toEqual(['a', 'b'])
  })
  it('sameSelection is order-insensitive', () => {
    expect(sameSelection(['a', 'b'], ['b', 'a'])).toBe(true)
    expect(sameSelection(['a'], ['a', 'b'])).toBe(false)
  })
})

describe('json helpers', () => {
  it('formatJsonForEdit pretty-prints / blanks absent', () => {
    expect(formatJsonForEdit(null)).toBe('')
    expect(formatJsonForEdit({ a: 1 })).toBe('{\n  "a": 1\n}')
  })
  it('parseJsonInput parses structure / clears empty / errors on garbage', () => {
    expect(parseJsonInput('')).toEqual({ ok: true, value: undefined })
    expect(parseJsonInput('{"a":1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseJsonInput('{bad}')).toEqual({ ok: false, error: 'Invalid JSON' })
  })
})
