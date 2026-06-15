// next-UX records-plane B2 · U2 gate — the saved-view config codec + browser helpers. Pure, no DOM.
// The decode side is the load-bearing one: `config` is opaque JSONB another client may have written
// partially or in a future shape, so decode must NEVER throw and must land on safe defaults.
import { describe, it, expect } from 'vitest'
import {
  decodeViewConfig,
  encodeViewConfig,
  decodeSort,
  decodeFilters,
  decodeStringArray,
  flattenPages,
  defaultSort,
  reconcileSort,
  nextSort,
} from './viewConfig'
import type { FieldDef } from '@/shared/records-view/types'

describe('decodeSort — only a valid {field, dir}', () => {
  it('reads a well-formed sort; defaults dir to asc', () => {
    expect(decodeSort({ field: 'name', dir: 'desc' })).toEqual({ field: 'name', dir: 'desc' })
    expect(decodeSort({ field: 'name', dir: 'sideways' })).toEqual({ field: 'name', dir: 'asc' })
    expect(decodeSort({ field: 'name' })).toEqual({ field: 'name', dir: 'asc' })
  })
  it('rejects junk → null', () => {
    for (const v of [null, undefined, 42, 'name', [], {}, { field: '' }, { dir: 'asc' }]) {
      expect(decodeSort(v)).toBeNull()
    }
  })
})

describe('decodeFilters — tolerant {field, op, value}', () => {
  it('keeps well-formed filters and defaults a missing op to eq (back-compat)', () => {
    expect(decodeFilters([{ field: 'tier', value: 'pro' }, { field: 'verified', value: true }, { field: 'n', value: 3 }]))
      .toEqual([{ field: 'tier', op: 'eq', value: 'pro' }, { field: 'verified', op: 'eq', value: true }, { field: 'n', op: 'eq', value: 3 }])
  })
  it('preserves a known op; an unknown op falls back to eq', () => {
    expect(decodeFilters([{ field: 'amt', op: 'gt', value: 100 }, { field: 'name', op: 'contains', value: 'ac' }, { field: 'x', op: 'bogus', value: 'v' }]))
      .toEqual([{ field: 'amt', op: 'gt', value: 100 }, { field: 'name', op: 'contains', value: 'ac' }, { field: 'x', op: 'eq', value: 'v' }])
  })
  it('keeps valueless ops (empty/notempty) with no value, dropping any value supplied', () => {
    expect(decodeFilters([{ field: 'email', op: 'empty' }, { field: 'phone', op: 'notempty', value: 'ignored' }]))
      .toEqual([{ field: 'email', op: 'empty' }, { field: 'phone', op: 'notempty' }])
  })
  it('drops junk entries; non-array → []', () => {
    expect(decodeFilters(null)).toEqual([])
    expect(decodeFilters('x')).toEqual([])
    expect(decodeFilters([{ field: '' , value: 'a' }, { field: 'f' }, { value: 1 }, 42, { field: 'f', value: {} }]))
      .toEqual([])
    expect(decodeFilters([{ field: 'keep', value: 'y' }, null, { field: 'drop', value: [] }]))
      .toEqual([{ field: 'keep', op: 'eq', value: 'y' }])
  })
})

describe('decodeStringArray — visibleFields', () => {
  it('keeps non-empty strings, drops the rest; non-array → []', () => {
    expect(decodeStringArray(['a', 'b'])).toEqual(['a', 'b'])
    expect(decodeStringArray(['a', '', 2, null, 'b'])).toEqual(['a', 'b'])
    expect(decodeStringArray(null)).toEqual([])
    expect(decodeStringArray('a')).toEqual([])
  })
})

describe('decodeViewConfig — tolerant, never throws', () => {
  it('decodes a full config incl. match + visibleFields + groupField + dateField', () => {
    expect(decodeViewConfig({ name: 'Hot leads', sort: { field: 'value', dir: 'desc' }, filters: [{ field: 'tier', op: 'eq', value: 'pro' }], match: 'any', visibleFields: ['name', 'value'], groupField: 'tier', dateField: 'close' }))
      .toEqual({ name: 'Hot leads', sort: { field: 'value', dir: 'desc' }, filters: [{ field: 'tier', op: 'eq', value: 'pro' }], match: 'any', visibleFields: ['name', 'value'], groupField: 'tier', dateField: 'close' })
  })
  it('lands on safe defaults for garbage / partial input (match → all)', () => {
    const empty = { name: '', sort: null, filters: [], match: 'all', visibleFields: [], groupField: null, dateField: null }
    expect(decodeViewConfig(null)).toEqual(empty)
    expect(decodeViewConfig('nope')).toEqual(empty)
    expect(decodeViewConfig([])).toEqual(empty)
    expect(decodeViewConfig({})).toEqual(empty)
    expect(decodeViewConfig({ name: 5, sort: 'x', filters: 'nope', match: 'sideways', visibleFields: 'x', groupField: 9, dateField: 9 })).toEqual(empty)
    expect(decodeViewConfig({ name: 'Just a name' })).toEqual({ ...empty, name: 'Just a name' })
  })
  it('an OLD config without the newer keys is backward-compatible → [] / null / match all', () => {
    const c = decodeViewConfig({ name: 'Legacy', sort: { field: 'v', dir: 'asc' }, filters: [] })
    expect(c.visibleFields).toEqual([])
    expect(c.groupField).toBeNull()
    expect(c.dateField).toBeNull()
    expect(c.match).toBe('all')
  })
  it('ignores unknown keys (forward-compatible)', () => {
    expect(decodeViewConfig({ name: 'V', sort: null, groupBy: 'tier', extra: 1 })).toEqual({ name: 'V', sort: null, filters: [], match: 'all', visibleFields: [], groupField: null, dateField: null })
  })
})

describe('encode ∘ decode round-trips', () => {
  it('a decoded config re-encodes to an equivalent document', () => {
    for (const cfg of [
      { name: 'A', sort: { field: 'f', dir: 'asc' as const }, filters: [{ field: 'tier', op: 'eq' as const, value: 'pro' }], match: 'all' as const, visibleFields: ['f', 'tier'], groupField: 'tier', dateField: 'close' },
      { name: '', sort: null, filters: [], match: 'all' as const, visibleFields: [], groupField: null, dateField: null },
      { name: 'B', sort: { field: 'g', dir: 'desc' as const }, filters: [{ field: 'v', op: 'eq' as const, value: true }, { field: 'n', op: 'gt' as const, value: 2 }], match: 'any' as const, visibleFields: [], groupField: null, dateField: null },
    ]) {
      expect(decodeViewConfig(encodeViewConfig(cfg))).toEqual(cfg)
    }
  })
})

describe('flattenPages', () => {
  it('concatenates page items in order; undefined → []', () => {
    expect(flattenPages(undefined)).toEqual([])
    expect(flattenPages([{ items: [{ id: '1', values: {} }] }, { items: [{ id: '2', values: {} }] }]))
      .toEqual([{ id: '1', values: {} }, { id: '2', values: {} }])
  })
})

describe('defaultSort — first sortable field, ascending', () => {
  const fields: FieldDef[] = [
    { key: 'name', type: 'text' },
    { key: 'tier', type: 'single_select', filterable: true },
    { key: 'value', type: 'currency', sortable: true },
  ]
  it('picks the first sortable field', () => {
    expect(defaultSort(fields)).toEqual({ field: 'value', dir: 'asc' })
  })
  it('returns null when nothing is sortable', () => {
    expect(defaultSort([{ key: 'a', type: 'text' }, { key: 'b', type: 'text', filterable: true }])).toBeNull()
  })
})

describe('reconcileSort — heal a stale sort against the live schema', () => {
  // deal post-rename: identity is `title` (sortable); `name` no longer exists. A persisted-cache sort on
  // `name` must NOT reach the query (the server 422s an unregistered field) — it falls back to the default.
  const dealFields: FieldDef[] = [
    { key: 'title', type: 'text', sortable: true },
    { key: 'amount', type: 'currency', sortable: true },
    { key: 'stage', type: 'single_select', filterable: true },
  ]
  it('keeps a sort whose field is a current sortable field', () => {
    expect(reconcileSort({ field: 'amount', dir: 'desc' }, dealFields)).toEqual({ field: 'amount', dir: 'desc' })
  })
  it('falls back to the default sort when the field was renamed away (name→title)', () => {
    expect(reconcileSort({ field: 'name', dir: 'asc' }, dealFields)).toEqual({ field: 'title', dir: 'asc' })
  })
  it('rejects a field that exists but is only filterable (not a valid sort key) → default', () => {
    expect(reconcileSort({ field: 'stage', dir: 'asc' }, dealFields)).toEqual({ field: 'title', dir: 'asc' })
  })
  it('falls back to null for a type with no sortable field (goal/task identity is un-promoted)', () => {
    const goalFields: FieldDef[] = [{ key: 'title', type: 'text' }, { key: 'kind', type: 'single_select' }]
    expect(reconcileSort({ field: 'name', dir: 'asc' }, goalFields)).toBeNull()
    expect(reconcileSort(null, goalFields)).toBeNull()
  })
  it('passes a null sort through to the default', () => {
    expect(reconcileSort(null, dealFields)).toEqual({ field: 'title', dir: 'asc' })
  })
})

describe('nextSort — header click', () => {
  it('flips dir on the same field, resets to asc on a new field', () => {
    expect(nextSort(null, 'name')).toEqual({ field: 'name', dir: 'asc' })
    expect(nextSort({ field: 'name', dir: 'asc' }, 'name')).toEqual({ field: 'name', dir: 'desc' })
    expect(nextSort({ field: 'name', dir: 'desc' }, 'name')).toEqual({ field: 'name', dir: 'asc' })
    expect(nextSort({ field: 'name', dir: 'desc' }, 'value')).toEqual({ field: 'value', dir: 'asc' })
  })
})
