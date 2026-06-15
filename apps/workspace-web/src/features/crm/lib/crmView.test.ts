import { describe, it, expect } from 'vitest'
import { CONTACT_FIELDS, contactTypeDefinition } from './crmView'
import { DEAL_FIELDS } from './dealView'

const byKey = (fields: readonly { key: string; type: string; relation?: unknown; rollup?: unknown; formula?: unknown; display?: string; filterable?: boolean }[], k: string) =>
  fields.find((f) => f.key === k)

describe('contactTypeDefinition', () => {
  it('registers the contact type with its field schema', () => {
    const def = contactTypeDefinition()
    expect(def.key).toBe('contact')
    expect(def.label).toBe('Contact')
    expect(def.fields).toBe(CONTACT_FIELDS)
  })
  it('promotes name / email / tier / lifetime_value to the list path (sortable|filterable)', () => {
    const promoted = CONTACT_FIELDS.filter((f) => f.sortable || f.filterable).map((f) => f.key)
    expect(promoted).toEqual(['name', 'email', 'tier', 'lifetime_value'])
  })
})

// Regression lock for the power-field ADOPTION (the engine's marquee fields are USED, not just available).
// If a refactor flattens these back to text/strings, these fail loudly.
describe('CRM uses the records power fields (relation / rollup / formula / multi_select / display)', () => {
  it('deal.contact is a RELATION to the contact record (not a name string)', () => {
    expect(byKey(DEAL_FIELDS, 'contact')).toMatchObject({ type: 'relation', relation: { kind: 'deal_contact', targetType: 'contact', direction: 'out' } })
  })
  it('deal.weighted_amount is a FORMULA displayed as currency', () => {
    const f = byKey(DEAL_FIELDS, 'weighted_amount')
    expect(f?.type).toBe('formula')
    expect(f?.display).toBe('currency')
    expect((f?.formula as { expr?: string })?.expr).toContain('stage')
  })
  it('deal.tags is a filterable MULTI_SELECT (→ the GIN has/has_any/has_all filter)', () => {
    expect(byKey(DEAL_FIELDS, 'tags')).toMatchObject({ type: 'multi_select', filterable: true })
  })
  it('deal.notes and contact have a RICH_TEXT markdown body', () => {
    expect(byKey(DEAL_FIELDS, 'notes')?.type).toBe('rich_text')
    expect(byKey(CONTACT_FIELDS, 'notes')?.type).toBe('rich_text')
  })
  it('contact.deals is the reverse RELATION and pipeline_value/deal_count are ROLLUPs', () => {
    expect(byKey(CONTACT_FIELDS, 'deals')).toMatchObject({ type: 'relation', relation: { direction: 'in' } })
    expect(byKey(CONTACT_FIELDS, 'pipeline_value')).toMatchObject({ type: 'rollup', rollup: { via: 'deals', field: 'amount', fn: 'sum' }, display: 'currency' })
    expect(byKey(CONTACT_FIELDS, 'deal_count')).toMatchObject({ type: 'rollup', rollup: { fn: 'count' }, display: 'number' })
  })
})
