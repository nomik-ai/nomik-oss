// Category bucketing — pure derivation unit test. Locks the keyword rules that
// classify the ~700 marketplace connectors (and the hand-built kinds) into the
// page's display sections, so a connector never silently lands in "Other".
import { describe, it, expect } from 'vitest'
import { bucketForCategoryText, categoryForEntry, CATEGORY_META, CATEGORY_ORDER } from './categories'
import type { CatalogEntry } from '../api/connectionsApi'

const entry = (kind: string, category: string | null = null): CatalogEntry =>
  ({ kind, displayName: kind, authModes: [], scopes: [], configured: true, inbound: false, category } as unknown as CatalogEntry)

describe('bucketForCategoryText', () => {
  // One representative free-text category per bucket (drawn from the real backend
  // descriptor table) → the section it must land in.
  const CASES: ReadonlyArray<readonly [string, string]> = [
    // Industry verticals win over the functional read of the same string.
    ['Real estate CRM', 'industry'],
    ['Automotive marketplace', 'industry'],
    ['Auto repair', 'industry'],
    ['Legal', 'industry'],
    ['Health / EHR', 'industry'],
    ['Restaurant reservations', 'industry'],
    ['Fitness & wellness', 'industry'],
    ['Field service', 'industry'],
    ['Insurance agency mgmt', 'industry'],
    ['Travel', 'industry'],
    ['Fleet telematics', 'industry'],
    ['Fundraising / CRM', 'industry'],
    // HR & people
    ['Payroll / HR', 'hr'],
    ['Recruiting / ATS', 'hr'],
    ['Benefits / vouchers', 'hr'],
    // Accounting, invoicing & tax
    ['Accounting', 'accounting'],
    ['E-invoicing', 'accounting'],
    ['Tax compliance', 'accounting'],
    ['Accounting / ERP', 'accounting'],
    // Banking & spend
    ['Business banking', 'banking'],
    ['Open banking', 'banking'],
    ['Spend management / cards', 'banking'],
    // Payments & billing
    ['Payments', 'payments'],
    ['Payment processor (PSP)', 'payments'],
    ['Subscriptions', 'payments'],
    // E-commerce & logistics
    ['E-commerce', 'commerce'],
    ['Marketplace', 'commerce'],
    ['Shipping (multi-carrier aggregator)', 'commerce'],
    ['Amazon seller tools', 'commerce'],
    // CRM, sales & support
    ['CRM', 'crm'],
    ['Sales intelligence', 'crm'],
    ['Support', 'crm'],
    ['GTM enrichment', 'crm'],
    // Marketing & content
    ['Email marketing', 'marketing'],
    ['Social', 'marketing'],
    ['SEO', 'marketing'],
    ['Reviews / reputation', 'marketing'],
    ['Surveys / NPS', 'marketing'],
    // Communication
    ['CPaaS messaging', 'communication'],
    ['Telephony', 'communication'],
    ['Video', 'communication'],
    // Developer, data & security
    ['Observability', 'developer'],
    ['Product analytics', 'developer'],
    ['Identity verification', 'developer'],
    ['Company registry / KYB', 'developer'],
    // Productivity & docs
    ['Project management', 'productivity'],
    ['E-signature', 'productivity'],
    ['Scheduling', 'productivity'],
    ['Meeting intelligence', 'productivity'],
    ['Product feedback', 'productivity'],
    // Automation
    ['Automation', 'automation'],
    ['Workflow automation', 'automation'],
  ]

  it.each(CASES)('classifies %s → %s', (text, bucket) => {
    expect(bucketForCategoryText(text)).toBe(bucket)
  })

  it('returns null for an empty / unknown category (caller falls back)', () => {
    expect(bucketForCategoryText(null)).toBeNull()
    expect(bucketForCategoryText('')).toBeNull()
    expect(bucketForCategoryText('Quux Frobnicator 9000')).toBeNull()
  })
})

describe('categoryForEntry', () => {
  it('LLM kinds are always AI, regardless of category text', () => {
    expect(categoryForEntry(entry('anthropic'))).toBe('ai')
    expect(categoryForEntry(entry('openai', 'Whatever'))).toBe('ai')
  })

  it('marketplace kinds use the backend category', () => {
    expect(categoryForEntry(entry('shopify', 'E-commerce'))).toBe('commerce')
    expect(categoryForEntry(entry('xero', 'Accounting'))).toBe('accounting')
  })

  it('hand-built kinds (no category) use the curated kind map', () => {
    expect(categoryForEntry(entry('slack'))).toBe('communication')
    expect(categoryForEntry(entry('stripe'))).toBe('payments')
    expect(categoryForEntry(entry('github'))).toBe('developer')
  })

  it('an unclassifiable, uncurated kind falls to other (never dropped)', () => {
    expect(categoryForEntry(entry('totally_unknown_kind'))).toBe('other')
  })
})

describe('taxonomy integrity', () => {
  it('every bucket a rule can emit has display metadata + an order slot', () => {
    for (const cat of CATEGORY_ORDER) expect(CATEGORY_META[cat]).toBeTruthy()
    // CATEGORY_ORDER is the full key set, sorted by order — no gaps, no dupes.
    expect(new Set(CATEGORY_ORDER).size).toBe(CATEGORY_ORDER.length)
  })
})
