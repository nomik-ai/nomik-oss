import { describe, it, expect } from 'vitest'
import type { FieldDef } from '@/shared/records-view/types'
import { autoMap, coerceCell, buildImportRows } from './csvImport'

const FIELDS: FieldDef[] = [
  { key: 'name', type: 'text', label: 'Full Name' },
  { key: 'lifetime_value', type: 'currency', label: 'Lifetime Value' },
  { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro'] },
  { key: 'verified', type: 'checkbox', label: 'Verified' },
  { key: 'tags', type: 'multi_select', label: 'Tags', options: ['a', 'b'] },
]

describe('autoMap', () => {
  it('matches headers to fields by normalized label or key, each field once', () => {
    expect(autoMap(['Full Name', 'lifetime value', 'tier', 'unknown'], FIELDS))
      .toEqual(['name', 'lifetime_value', 'tier', null])
  })
  it('does not reuse a field for two columns', () => {
    expect(autoMap(['name', 'name'], FIELDS)).toEqual(['name', null])
  })
})

describe('coerceCell', () => {
  const f = (type: string): FieldDef => ({ key: 'k', type } as FieldDef)
  it('omits empty cells', () => {
    expect(coerceCell('', f('text'))).toBeUndefined()
    expect(coerceCell('   ', f('number'))).toBeUndefined()
  })
  it('coerces numbers, passing bad values through for the server to flag', () => {
    expect(coerceCell('42', f('currency'))).toBe(42)
    expect(coerceCell('abc', f('number'))).toBe('abc')
  })
  it('coerces checkboxes from common truthy/falsey tokens', () => {
    expect(coerceCell('Yes', f('checkbox'))).toBe(true)
    expect(coerceCell('0', f('checkbox'))).toBe(false)
    expect(coerceCell('maybe', f('checkbox'))).toBe('maybe')
  })
  it('splits multi_select on semicolons', () => {
    expect(coerceCell('a; b ;', f('multi_select'))).toEqual(['a', 'b'])
  })
  it('trims text', () => {
    expect(coerceCell('  hi  ', f('text'))).toBe('hi')
  })
})

describe('buildImportRows', () => {
  it('builds fields objects, skipping unmapped columns + empty cells', () => {
    const rows = [['Ada', '1999', 'pro'], ['Bo', '', '']]
    const mapping = ['name', 'lifetime_value', 'tier']
    expect(buildImportRows(rows, mapping, FIELDS)).toEqual([
      { name: 'Ada', lifetime_value: 1999, tier: 'pro' },
      { name: 'Bo' },
    ])
  })
  it('ignores null-mapped columns', () => {
    expect(buildImportRows([['x', 'ignore me']], ['name', null], FIELDS)).toEqual([{ name: 'x' }])
  })
})
