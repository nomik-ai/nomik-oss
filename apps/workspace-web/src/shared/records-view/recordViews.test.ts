// Gate: records-plane B2 · U2 view-shaping. Board grouping + calendar bucketing + field heuristics.
// Run: pnpm exec vitest run src/shared/records-view/recordViews.test.ts
import { describe, it, expect } from 'vitest'
import { groupByField, bucketByDate, pickGroupField, pickDateField, pickTitleField, rowTitle, promotedColumns, UNCATEGORIZED } from './recordViews'
import type { FieldDef, RecordListRow } from './types'

const stage: FieldDef = { key: 'stage', type: 'single_select', label: 'Stage', options: ['lead', 'won', 'lost'], filterable: true }
const close: FieldDef = { key: 'close', type: 'date', sortable: true }
const row = (id: string, values: Record<string, unknown>): RecordListRow => ({ id, values })

describe('groupByField', () => {
  it('one lane per option in declared order, rows bucketed by value', () => {
    const rows = [row('a', { stage: 'lead' }), row('b', { stage: 'won' }), row('c', { stage: 'lead' })]
    const lanes = groupByField(rows, stage)
    expect(lanes.map((l) => l.key)).toEqual(['lead', 'won', 'lost'])
    expect(lanes.map((l) => l.label)).toEqual(['Lead', 'Won', 'Lost'])
    expect(lanes[0].rows.map((r) => r.id)).toEqual(['a', 'c'])
    expect(lanes[1].rows.map((r) => r.id)).toEqual(['b'])
    expect(lanes[2].rows).toEqual([]) // empty option still renders a (droppable) lane
  })
  it('empty / off-enum values fall into a trailing Uncategorized lane', () => {
    const rows = [row('a', { stage: 'lead' }), row('b', {}), row('c', { stage: 'bogus' }), row('d', { stage: null })]
    const lanes = groupByField(rows, stage)
    const last = lanes[lanes.length - 1]
    expect(last.key).toBe(UNCATEGORIZED)
    expect(last.rows.map((r) => r.id)).toEqual(['b', 'c', 'd'])
  })
  it('no Uncategorized lane when every row matches an option', () => {
    const lanes = groupByField([row('a', { stage: 'won' })], stage)
    expect(lanes.some((l) => l.key === UNCATEGORIZED)).toBe(false)
  })
})

describe('bucketByDate', () => {
  it('buckets by ISO day; ignores empty/garbage; datetime → its day', () => {
    const rows = [
      row('a', { close: '2026-06-18' }),
      row('b', { close: '2026-06-18' }),
      row('c', { close: '2026-07-02T09:30:00Z' }),
      row('d', { close: null }),
      row('e', { close: 'nope' }),
    ]
    const m = bucketByDate(rows, close)
    expect(m.get('2026-06-18')?.map((r) => r.id)).toEqual(['a', 'b'])
    expect(m.get('2026-07-02')?.map((r) => r.id)).toEqual(['c'])
    expect([...m.keys()].sort()).toEqual(['2026-06-18', '2026-07-02'])
  })
})

describe('field heuristics', () => {
  const fields: FieldDef[] = [
    { key: 'title', type: 'text', sortable: true },
    stage,
    close,
    { key: 'note', type: 'long_text' },
    { key: 'cat', type: 'single_select', options: ['x'] }, // unpromoted → not a group candidate
  ]
  it('pickGroupField = first PROMOTED single_select', () => {
    expect(pickGroupField(fields)?.key).toBe('stage')
    expect(pickGroupField([{ key: 'c', type: 'single_select', options: ['x'] }])).toBeNull()
  })
  it('pickDateField = first PROMOTED date/datetime', () => {
    expect(pickDateField(fields)?.key).toBe('close')
    expect(pickDateField([{ key: 'd', type: 'date' }])).toBeNull()
  })
})

// Title-field identity CONTRACT — the SAME case table as the backend records-title-field-test.ts
// (pickTitleFieldKey). Keep both identical: the FE renders the title column from this field and the backend
// projects `row.title` from it, so a drift between the two heuristics splits the column header from its value.
describe('pickTitleField identity contract (lockstep with backend pickTitleFieldKey)', () => {
  const cases: { fields: FieldDef[]; expect: string | null; why: string }[] = [
    {
      fields: [
        { key: 'title', type: 'text', sortable: true },
        { key: 'stage', type: 'single_select', options: ['lead', 'won'], filterable: true },
        { key: 'close', type: 'date', sortable: true },
        { key: 'note', type: 'long_text' },
        { key: 'cat', type: 'single_select', options: ['x'] },
      ],
      expect: 'title', why: 'a name/title-keyed text field wins',
    },
    {
      fields: [
        { key: 'stage', type: 'single_select', options: ['lead', 'won'], filterable: true },
        { key: 'close', type: 'date', sortable: true },
      ],
      expect: 'stage', why: 'no text field → first promoted (sortable|filterable)',
    },
    { fields: [{ key: 'currency', type: 'text' }, { key: 'name', type: 'text' }], expect: 'name', why: 'a name/title key beats an earlier non-identity text field' },
    { fields: [{ key: 'amount', type: 'currency' }, { key: 'counterparty_name', type: 'text' }], expect: 'counterparty_name', why: 'first text field when no name/title key' },
    { fields: [], expect: null, why: 'no fields → null' },
  ]
  for (const c of cases) {
    it(`→ ${c.expect} (${c.why})`, () => {
      expect(pickTitleField(c.fields)?.key ?? null).toBe(c.expect)
    })
  }
})

describe('rowTitle', () => {
  const name: FieldDef = { key: 'name', type: 'text', sortable: true }
  it('uses the backend-projected title when the field is un-promoted (not in values)', () => {
    expect(rowTitle({ id: '1', title: 'Mika Blaizot', values: {} }, name)).toBe('Mika Blaizot')
  })
  it('prefers the promoted values entry when present, else falls back to title', () => {
    expect(rowTitle({ id: '1', title: 'stale', values: { name: 'Fresh' } }, name)).toBe('Fresh') // promoted value wins
    expect(rowTitle({ id: '1', title: 'From title', values: {} }, name)).toBe('From title') // un-promoted (absent) → title
  })
  it('is undefined when the type has no title field', () => {
    expect(rowTitle({ id: '1', title: 'x', values: {} }, null)).toBeUndefined()
  })
})

describe('promotedColumns', () => {
  it('keeps only promoted fields in schema order; label falls back to the key', () => {
    const cols = promotedColumns([
      { key: 'name', type: 'text', label: 'Name', sortable: true },
      { key: 'email', type: 'email', label: 'Email' }, // not promoted → dropped
      { key: 'tier', type: 'single_select', options: ['free'], filterable: true }, // no label → key
    ])
    expect(cols).toEqual([
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'tier', label: 'tier', type: 'single_select' },
    ])
  })
})
