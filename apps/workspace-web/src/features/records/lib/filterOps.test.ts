import { describe, it, expect } from 'vitest'
import type { FieldDef } from '@/shared/records-view/types'
import { operatorsForField, opLabel, defaultOp, valueControl, isValueless, isCompleteFilter } from './filterOps'

const fd = (type: string, extra: Partial<FieldDef> = {}): FieldDef => ({ key: 'f', type, ...extra } as FieldDef)

describe('operatorsForField', () => {
  it('offers contains-first for text-like fields', () => {
    expect(operatorsForField('text')).toEqual(['contains', 'eq', 'neq', 'empty', 'notempty'])
    expect(operatorsForField('email')[0]).toBe('contains')
  })
  it('offers comparison ops for numeric and temporal fields', () => {
    expect(operatorsForField('currency')).toEqual(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty'])
    expect(operatorsForField('date')).toContain('gt')
  })
  it('limits single_select to equality + presence, and checkbox to eq', () => {
    expect(operatorsForField('single_select')).toEqual(['eq', 'neq', 'empty', 'notempty'])
    expect(operatorsForField('checkbox')).toEqual(['eq'])
  })
  it('never offers contains where the engine would reject it (non-text)', () => {
    for (const t of ['number', 'currency', 'date', 'datetime', 'single_select', 'checkbox']) {
      expect(operatorsForField(t)).not.toContain('contains')
    }
  })
})

describe('opLabel', () => {
  it('uses after/before for temporal comparisons and math glyphs otherwise', () => {
    expect(opLabel('gt', 'date')).toBe('after')
    expect(opLabel('lt', 'datetime')).toBe('before')
    expect(opLabel('gt', 'number')).toBe('>')
    expect(opLabel('lte', 'currency')).toBe('≤')
  })
  it('labels presence + equality ops', () => {
    expect(opLabel('eq', 'text')).toBe('is')
    expect(opLabel('neq', 'text')).toBe('is not')
    expect(opLabel('empty', 'text')).toBe('is empty')
    expect(opLabel('notempty', 'text')).toBe('is not empty')
  })
})

describe('defaultOp', () => {
  it('defaults text to contains, everything else to eq', () => {
    expect(defaultOp('long_text')).toBe('contains')
    expect(defaultOp('currency')).toBe('eq')
    expect(defaultOp('single_select')).toBe('eq')
  })
})

describe('valueControl', () => {
  it('drops the value control for valueless ops', () => {
    expect(valueControl(fd('text'), 'empty')).toBe('none')
    expect(valueControl(fd('currency'), 'notempty')).toBe('none')
  })
  it('maps field types to their input control', () => {
    expect(valueControl(fd('single_select'), 'eq')).toBe('select')
    expect(valueControl(fd('checkbox'), 'eq')).toBe('checkbox')
    expect(valueControl(fd('date'), 'gt')).toBe('date')
    expect(valueControl(fd('datetime'), 'gt')).toBe('datetime')
    expect(valueControl(fd('currency'), 'gte')).toBe('number')
    expect(valueControl(fd('email'), 'contains')).toBe('text')
  })
})

describe('isValueless / isCompleteFilter', () => {
  it('treats empty/notempty as valueless and always complete', () => {
    expect(isValueless('empty')).toBe(true)
    expect(isValueless('notempty')).toBe(true)
    expect(isValueless('eq')).toBe(false)
    expect(isCompleteFilter({ op: 'empty' })).toBe(true)
  })
  it('requires a value for value-bearing ops (but accepts false and 0)', () => {
    expect(isCompleteFilter({ op: 'eq', value: '' })).toBe(false)
    expect(isCompleteFilter({ op: 'eq', value: undefined })).toBe(false)
    expect(isCompleteFilter({ op: 'eq', value: 'pro' })).toBe(true)
    expect(isCompleteFilter({ op: 'eq', value: false })).toBe(true)
    expect(isCompleteFilter({ op: 'gt', value: 0 })).toBe(true)
  })
})
