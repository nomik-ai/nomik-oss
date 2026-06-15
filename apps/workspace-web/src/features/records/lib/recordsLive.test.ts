import { describe, it, expect } from 'vitest'
import type { InfiniteData } from '@tanstack/react-query'
import type { FieldDef } from '@/shared/records-view/types'
import type { RecordPage } from '../api/types'
import {
  valueSatisfiesFilter, rowMatchesFilters, setCellInPages, removeRowFromPages, findRowInPages,
  parseListKey, variantsToEvict, fieldTypeResolver,
} from './recordsLive'
import type { RecordFilter } from './viewConfig'

// A field-type resolver over a small fixed schema mirroring the records taxonomy.
const FIELDS: FieldDef[] = [
  { key: 'name', type: 'text' },
  { key: 'stage', type: 'single_select' },
  { key: 'amount', type: 'currency' },
  { key: 'score', type: 'number' },
  { key: 'won', type: 'checkbox' },
  { key: 'due', type: 'date' },
]
const ft = fieldTypeResolver(FIELDS)

describe('valueSatisfiesFilter — mirrors PostgresRecordsRepository.filterClause', () => {
  it('empty / notempty map to IS NULL / IS NOT NULL', () => {
    expect(valueSatisfiesFilter(null, 'empty', undefined, 'text')).toBe(true)
    expect(valueSatisfiesFilter(undefined, 'empty', undefined, 'text')).toBe(true)
    expect(valueSatisfiesFilter('', 'empty', undefined, 'text')).toBe(false)   // '' is NOT NULL server-side
    expect(valueSatisfiesFilter('x', 'notempty', undefined, 'text')).toBe(true)
    expect(valueSatisfiesFilter(null, 'notempty', undefined, 'text')).toBe(false)
  })

  it('a NULL/absent cell fails EVERY value-bearing op (SQL three-valued logic) — incl. neq', () => {
    for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains'] as const) {
      expect(valueSatisfiesFilter(null, op, 'anything', 'text')).toBe(false)
      expect(valueSatisfiesFilter(undefined, op, 'anything', 'number')).toBe(false)
    }
  })

  it('contains is a case-insensitive substring on text', () => {
    expect(valueSatisfiesFilter('Acme Corp', 'contains', 'acme', 'text')).toBe(true)
    expect(valueSatisfiesFilter('Acme Corp', 'contains', 'xyz', 'text')).toBe(false)
  })

  it('text eq/neq is case-SENSITIVE (engine `=` on text is exact)', () => {
    expect(valueSatisfiesFilter('Open', 'eq', 'Open', 'single_select')).toBe(true)
    expect(valueSatisfiesFilter('Open', 'eq', 'open', 'single_select')).toBe(false)
    expect(valueSatisfiesFilter('Open', 'neq', 'Closed', 'single_select')).toBe(true)
  })

  it('numeric comparisons coerce string-typed promoted values (pg numeric → string over the wire)', () => {
    expect(valueSatisfiesFilter('150000', 'eq', 150000, 'currency')).toBe(true)
    expect(valueSatisfiesFilter('150000', 'gt', 100000, 'currency')).toBe(true)
    expect(valueSatisfiesFilter('150000', 'lt', 100000, 'currency')).toBe(false)
    expect(valueSatisfiesFilter('99.5', 'gte', 99.5, 'number')).toBe(true)
    expect(valueSatisfiesFilter('not-a-number', 'gt', 1, 'number')).toBe(false)
  })

  it('checkbox compares as booleans', () => {
    expect(valueSatisfiesFilter(true, 'eq', true, 'checkbox')).toBe(true)
    expect(valueSatisfiesFilter('true', 'eq', true, 'checkbox')).toBe(true)
    expect(valueSatisfiesFilter(false, 'eq', true, 'checkbox')).toBe(false)
    expect(valueSatisfiesFilter(false, 'neq', true, 'checkbox')).toBe(true)
  })

  it('temporal comparisons order by instant', () => {
    expect(valueSatisfiesFilter('2026-06-10', 'gt', '2026-06-01', 'date')).toBe(true)
    expect(valueSatisfiesFilter('2026-06-10', 'lt', '2026-06-01', 'date')).toBe(false)
    expect(valueSatisfiesFilter('2026-06-01', 'eq', '2026-06-01', 'date')).toBe(true)
  })
})

describe('rowMatchesFilters — AND/OR membership', () => {
  const filters = (fs: RecordFilter[]) => fs
  it('empty filters always match (engine adds no predicate)', () => {
    expect(rowMatchesFilters({ stage: 'lead' }, [], 'all', ft)).toBe(true)
    expect(rowMatchesFilters({ stage: 'lead' }, [], 'any', ft)).toBe(true)
  })
  it("'all' = AND", () => {
    const fs = filters([{ field: 'stage', op: 'eq', value: 'open' }, { field: 'amount', op: 'gt', value: 1000 }])
    expect(rowMatchesFilters({ stage: 'open', amount: '5000' }, fs, 'all', ft)).toBe(true)
    expect(rowMatchesFilters({ stage: 'open', amount: '500' }, fs, 'all', ft)).toBe(false)
  })
  it("'any' = OR", () => {
    const fs = filters([{ field: 'stage', op: 'eq', value: 'open' }, { field: 'amount', op: 'gt', value: 1000 }])
    expect(rowMatchesFilters({ stage: 'done', amount: '5000' }, fs, 'any', ft)).toBe(true)   // amount carries it
    expect(rowMatchesFilters({ stage: 'done', amount: '500' }, fs, 'any', ft)).toBe(false)
  })
})

// ── page transforms ──────────────────────────────────────────────────────────────
const page = (...ids: string[]): RecordPage => ({ items: ids.map((id) => ({ id, values: { stage: 'open' } })), nextCursor: null })
const infinite = (...pages: RecordPage[]): InfiniteData<RecordPage> => ({ pages, pageParams: pages.map(() => null) })

describe('page transforms are pure + structure-preserving', () => {
  it('setCellInPages updates only the target row, across pages', () => {
    const data = infinite(page('a', 'b'), page('c'))
    const next = setCellInPages(data, 'b', 'stage', 'won')
    expect(findRowInPages(next, 'b')?.values.stage).toBe('won')
    expect(findRowInPages(next, 'a')?.values.stage).toBe('open')
    expect(next).not.toBe(data)                                   // new reference
    expect(data.pages[0].items[1].values.stage).toBe('open')      // original untouched
  })
  it('removeRowFromPages drops the row from whichever page holds it', () => {
    const data = infinite(page('a', 'b'), page('c'))
    const next = removeRowFromPages(data, 'b')
    expect(findRowInPages(next, 'b')).toBeUndefined()
    expect(next.pages[0].items.map((r) => r.id)).toEqual(['a'])
    expect(next.pages[1].items.map((r) => r.id)).toEqual(['c'])
  })
})

describe('parseListKey', () => {
  it('extracts filters + match from a records-list key', () => {
    const filters: RecordFilter[] = [{ field: 'stage', op: 'eq', value: 'open' }]
    const key = ['records-list', 'ws1', 'deal', 'amount', 'desc', JSON.stringify(filters), 'any', 'acme']
    const parsed = parseListKey(key)
    expect(parsed.filters).toEqual(filters)
    expect(parsed.match).toBe('any')
  })
  it('tolerates a malformed key (no filters → never evicts)', () => {
    expect(parseListKey(['records-list', 'ws1', 'deal']).filters).toEqual([])
    expect(parseListKey(['records-list', 'ws1', 'deal', null, null, 'not-json', 'all', '']).filters).toEqual([])
  })
})

describe('variantsToEvict — the per-variant eviction decision', () => {
  const keyFor = (filters: RecordFilter[], match = 'all') =>
    ['records-list', 'ws1', 'deal', null, null, JSON.stringify(filters), match, ''] as const

  it('evicts only from variants whose filter the edited field now violates', () => {
    const openOnly = keyFor([{ field: 'stage', op: 'eq', value: 'open' }])
    const allRecords = keyFor([])                                    // no filters
    const variants = [
      [openOnly, infinite(page('a'))] as const,                      // shows 'a', filters on stage
      [allRecords, infinite(page('a'))] as const,                    // shows 'a', no filters
    ]
    // 'a' just moved stage open → done; new values reflect that.
    const evict = variantsToEvict(variants, 'a', { stage: 'done' }, 'stage', ft)
    expect(evict).toHaveLength(1)
    expect(evict[0]).toBe(openOnly)                                  // only the narrowed view evicts
  })

  it('does NOT evict when the row still matches after the edit', () => {
    const openOnly = keyFor([{ field: 'stage', op: 'eq', value: 'open' }])
    const variants = [[openOnly, infinite(page('a'))] as const]
    const evict = variantsToEvict(variants, 'a', { stage: 'open' }, 'stage', ft) // edited a different aspect; still open
    expect(evict).toHaveLength(0)
  })

  it('does NOT evict when the edited field is absent from the variant filters (membership unchanged)', () => {
    const byAmount = keyFor([{ field: 'amount', op: 'gt', value: 1000 }])
    const variants = [[byAmount, infinite(page('a'))] as const]
    const evict = variantsToEvict(variants, 'a', { stage: 'done', amount: '5000' }, 'stage', ft)
    expect(evict).toHaveLength(0)
  })

  it('skips variants that do not currently show the row', () => {
    const openOnly = keyFor([{ field: 'stage', op: 'eq', value: 'open' }])
    const variants = [[openOnly, infinite(page('b'))] as const]      // shows 'b', not 'a'
    expect(variantsToEvict(variants, 'a', { stage: 'done' }, 'stage', ft)).toHaveLength(0)
  })

  it("respects 'any' (OR) — no eviction while another clause still holds", () => {
    const orView = ['records-list', 'ws1', 'deal', null, null,
      JSON.stringify([{ field: 'stage', op: 'eq', value: 'open' }, { field: 'amount', op: 'gt', value: 1000 }]), 'any', ''] as const
    const variants = [[orView, infinite(page('a'))] as const]
    // stage changed to done, but amount 5000 > 1000 still satisfies the OR.
    expect(variantsToEvict(variants, 'a', { stage: 'done', amount: '5000' }, 'stage', ft)).toHaveLength(0)
    // now amount also fails → evict.
    expect(variantsToEvict(variants, 'a', { stage: 'done', amount: '500' }, 'stage', ft)).toHaveLength(1)
  })
})
