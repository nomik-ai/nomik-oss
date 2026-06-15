import { describe, it, expect } from 'vitest'
import { enrichDomain, domainOf } from './enrichDomain'

describe('domainOf', () => {
  it('pulls the domain out of an email, a URL, or a bare host', () => {
    expect(domainOf('jane@acme.io')).toBe('acme.io')
    expect(domainOf('https://acme.io/team')).toBe('acme.io')
    expect(domainOf('ACME.IO')).toBe('acme.io')
  })
  it('returns null for junk / empty', () => {
    expect(domainOf('')).toBeNull()
    expect(domainOf('not a domain')).toBeNull()
    expect(domainOf(undefined)).toBeNull()
  })
})

describe('enrichDomain', () => {
  it('flags a consumer mailbox as personal and guesses nothing', () => {
    const e = enrichDomain('jane@gmail.com')
    expect(e).toMatchObject({ domain: 'gmail.com', personal: true, industry: null })
    expect(e.stack).toHaveLength(0)
    expect(e.connectors).toHaveLength(0)
    expect(e.intentTokens).toHaveLength(0)
  })

  it('infers SaaS from a .io domain and proposes a dev/payments stack', () => {
    const e = enrichDomain('founder@acme.io')
    expect(e.industry).toBe('SaaS / software')
    expect(e.stack).toContain('GitHub')
    expect(e.intentTokens).toContain('saas')
    expect(e.connectors.map((c) => c.kind)).toContain('stripe')
    // every proposed connector carries a human rationale
    expect(e.connectors.every((c) => c.rationale.length > 0)).toBe(true)
  })

  it('infers E-commerce from a shop-flavoured domain', () => {
    const e = enrichDomain('owner@bestcoffee.store')
    expect(e.industry).toBe('E-commerce')
    expect(e.connectors.map((c) => c.kind)).toContain('shopify')
    expect(e.intentTokens).toContain('ecommerce')
  })

  it('falls back to a mail+calendar+chat stack when the industry is unknown (still useful)', () => {
    const e = enrichDomain('hi@randomname.com')
    expect(e.personal).toBe(false)
    expect(e.industry).toBeNull()
    expect(e.connectors.map((c) => c.kind)).toEqual(expect.arrayContaining(['gmail', 'google_calendar', 'slack']))
    expect(e.intentTokens).toHaveLength(0) // no industry signal → don't bias the squad pick
  })

  it('is fail-soft on empty input', () => {
    expect(enrichDomain(null)).toMatchObject({ domain: null, personal: false, industry: null })
  })
})
