import { describe, it, expect } from 'vitest'
import { discoverSaasTools, mapDomainToConnector } from './saasClient'
import type { SenderProfile } from './types'

const NOW = 1_700_000_000_000
const DAY = 86_400_000
const sender = (p: Partial<SenderProfile> & Pick<SenderProfile, 'domain' | 'role'>): SenderProfile => ({
  email: `x@${p.domain}`, emails: [`x@${p.domain}`], name: p.domain, inbound: 5, outbound: 0, replied: false,
  bulk: true, firstSeen: NOW - 400 * DAY, lastSeen: NOW - DAY, sensitivity: 'normal', bucket: 'business',
  human: false, noise: false, priority: 1, ...p,
})

describe('mapDomainToConnector', () => {
  it('maps known SaaS domains (incl. subdomains) and returns null for unknown', () => {
    expect(mapDomainToConnector('stripe.com')).toBe('stripe')
    expect(mapDomainToConnector('billing.stripe.com')).toBe('stripe')
    expect(mapDomainToConnector('randomtool.io')).toBeNull()
  })
})

describe('discoverSaasTools (client mirror)', () => {
  const senders: SenderProfile[] = [
    sender({ domain: 'stripe.com', role: 'organization', sensitivity: 'financial', lastSeen: NOW - 3 * DAY }),    // active, connectable
    sender({ domain: 'webflow.com', role: 'organization', sensitivity: 'financial', lastSeen: NOW - 270 * DAY }), // dormant billing, no connector
    sender({ domain: 'friend.com', role: 'person', bulk: false }),                                                // a person
    sender({ domain: 'newsletter.io', role: 'bulk', sensitivity: 'normal' }),                                     // bulk noise
  ]

  it('finds the tools you pay for, classifies active vs dormant, maps connectors', () => {
    const tools = discoverSaasTools(senders, NOW)
    expect(tools.map((t) => t.domain)).toEqual(['stripe.com', 'webflow.com']) // active+connectable first
    const stripe = tools[0]
    expect(stripe.status).toBe('active')
    expect(stripe.connectorKind).toBe('stripe')
    expect(stripe.spend).toBe(true)
    const webflow = tools[1]
    expect(webflow.status).toBe('dormant') // "still charging you?"
    expect(webflow.connectorKind).toBeNull()
  })
})
