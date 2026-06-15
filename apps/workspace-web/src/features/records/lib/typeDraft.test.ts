import { describe, it, expect } from 'vitest'
import type { FieldDef } from '@/shared/records-view/types'
import {
  slugify, needsOptions, isPromotable, emptyField, draftFromType, validateDraft, isValidDraft, toDefinition, type TypeDraft,
} from './typeDraft'

const draft = (over: Partial<TypeDraft> = {}): TypeDraft => ({ key: 'lead', label: 'Lead', fields: [{ ...emptyField(), key: 'name', label: 'Name', type: 'text' }], ...over })

describe('slugify', () => {
  it('lowercases + snake_cases a label', () => {
    expect(slugify('Lifetime Value')).toBe('lifetime_value')
    expect(slugify('  Deal Stage!! ')).toBe('deal_stage')
  })
  it('prefixes when it would not start with a letter, and handles empty', () => {
    expect(slugify('123 go')).toBe('f_123_go')
    expect(slugify('!!!')).toBe('')
  })
})

describe('needsOptions / isPromotable', () => {
  it('only selects need options', () => {
    expect(needsOptions('single_select')).toBe(true)
    expect(needsOptions('multi_select')).toBe(true)
    expect(needsOptions('text')).toBe(false)
  })
  it('everything except multi_select is promotable', () => {
    expect(isPromotable('multi_select')).toBe(false)
    expect(isPromotable('single_select')).toBe(true)
    expect(isPromotable('currency')).toBe(true)
  })
})

describe('validateDraft', () => {
  it('passes a well-formed new type', () => {
    expect(isValidDraft(validateDraft(draft(), { isNew: true }))).toBe(true)
  })
  it('requires label, a valid key (new only), and at least one field', () => {
    expect(validateDraft(draft({ label: '  ' }), { isNew: true }).form).toContain('A label is required.')
    expect(validateDraft(draft({ key: '1bad' }), { isNew: true }).form.some((m) => m.startsWith('Key must be'))).toBe(true)
    // key is immutable on edit → not validated when isNew=false
    expect(validateDraft(draft({ key: '1bad' }), { isNew: false }).form.some((m) => m.startsWith('Key must be'))).toBe(false)
    expect(validateDraft(draft({ fields: [] }), { isNew: true }).form).toContain('Add at least one field.')
  })
  it('flags a bad field key, duplicates, and a select with no options', () => {
    expect(validateDraft(draft({ fields: [{ ...emptyField(), key: 'Bad Key' }] }), { isNew: true }).field[0]).toMatch(/snake_case/)
    const dup = validateDraft(draft({ fields: [{ ...emptyField(), key: 'x' }, { ...emptyField(), key: 'x' }] }), { isNew: true })
    expect(dup.field[1]).toMatch(/Duplicate/)
    const sel = validateDraft(draft({ fields: [{ ...emptyField(), key: 'tier', type: 'single_select', options: '' }] }), { isNew: true })
    expect(sel.field[0]).toMatch(/needs at least one option/)
  })
})

describe('toDefinition', () => {
  it('produces clean FieldDefs: trims label, parses options, keeps promote flags', () => {
    const d = draft({ fields: [
      { ...emptyField(), key: 'tier', label: ' Tier ', type: 'single_select', options: 'free, pro , enterprise', filterable: true },
      { ...emptyField(), key: 'value', label: '', type: 'currency', sortable: true, required: true },
    ] })
    const out = toDefinition(d)
    expect(out).toEqual({
      key: 'lead', label: 'Lead', fields: [
        { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
        { key: 'value', type: 'currency', required: true, sortable: true },
      ],
    })
  })
  it('multi_select keeps FILTERABLE (§3.8 GIN membership) but never sortable (an array has no order)', () => {
    const d = draft({ fields: [{ ...emptyField(), key: 'tags', type: 'multi_select', options: 'a,b', sortable: true, filterable: true }] })
    expect(toDefinition(d).fields[0]).toEqual({ key: 'tags', type: 'multi_select', options: ['a', 'b'], filterable: true })
  })
  it('§3.3-filter: a filtered rollup builds rollup.where (in/not_in split on comma, numeric cast)', () => {
    const d = draft({ fields: [
      { ...emptyField(), key: 'open_pipe', type: 'rollup', rollVia: 'deals', rollField: 'amount', rollFn: 'sum', rollWhereField: 'stage', rollWhereOp: 'not_in', rollWhereValue: 'won, lost' },
      { ...emptyField(), key: 'big', type: 'rollup', rollVia: 'deals', rollField: 'amount', rollFn: 'count', rollWhereField: 'amount', rollWhereOp: 'gte', rollWhereValue: '1000' },
    ] })
    const out = toDefinition(d).fields
    expect(out[0].rollup).toEqual({ via: 'deals', field: 'amount', fn: 'sum', where: { field: 'stage', op: 'not_in', value: ['won', 'lost'] } })
    expect(out[1].rollup).toEqual({ via: 'deals', field: 'amount', fn: 'count', where: { field: 'amount', op: 'gte', value: 1000 } })
  })
  it('a rollup with no filter field omits where entirely', () => {
    const d = draft({ fields: [{ ...emptyField(), key: 'all', type: 'rollup', rollVia: 'deals', rollField: 'amount', rollFn: 'sum' }] })
    expect(toDefinition(d).fields[0].rollup).toEqual({ via: 'deals', field: 'amount', fn: 'sum' })
  })
})

describe('draftFromType — edit seed marks existing fields + remembers original keys', () => {
  it('maps a type into a draft with existing=true, originalKey, and options joined', () => {
    const fields: FieldDef[] = [{ key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro'], filterable: true }]
    const d = draftFromType({ key: 'contact', label: 'Contact', fields })
    expect(d.fields[0]).toMatchObject({ key: 'tier', originalKey: 'tier', label: 'Tier', type: 'single_select', required: false, sortable: false, filterable: true, options: 'free, pro', existing: true })
    // §3.7 — the builder diffs key vs originalKey on save: an edited key becomes an explicit rename.
  })
})
