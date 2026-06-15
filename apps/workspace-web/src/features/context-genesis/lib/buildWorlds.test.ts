import { describe, it, expect } from 'vitest'
import { buildWorlds, buildTicker, worldOfBucket, branchOf } from './buildWorlds'
import type { SenderProfile, SweepEvent } from './types'

// A SenderProfile factory — only the fields the worlds derivation reads need to be meaningful.
function sender(p: Partial<SenderProfile> & Pick<SenderProfile, 'email' | 'bucket' | 'role'>): SenderProfile {
  return {
    emails: [p.email], domain: p.email.split('@')[1] ?? 'x.com', name: p.email.split('@')[0],
    inbound: 1, outbound: 0, replied: false, bulk: false, firstSeen: 0, lastSeen: 0,
    sensitivity: 'normal', human: p.role === 'person', noise: false, priority: 1, ...p,
  }
}

const snapshot = (senders: SenderProfile[], extra: Partial<SweepEvent> = {}): SweepEvent => ({
  type: 'snapshot', ms: 100, senders, fetched: senders.length, totalSenders: senders.length, ...extra,
})

describe('worldOfBucket', () => {
  it('maps bucket to the two worlds (D1)', () => {
    expect(worldOfBucket('personal')).toBe('personal')
    expect(worldOfBucket('business')).toBe('professional')
  })
})

describe('branchOf — honest taxonomy, most-specific tier wins', () => {
  it('sensitive beats person/org (a sensitive contact is Private, not People)', () => {
    expect(branchOf(sender({ email: 'a@b.com', bucket: 'personal', role: 'person', sensitivity: 'sensitive' })).key).toBe('private')
  })
  it('bulk → subscriptions, financial → finance, person → people, org → providers', () => {
    expect(branchOf(sender({ email: 'a@b.com', bucket: 'business', role: 'organization', bulk: true })).key).toBe('subscriptions')
    expect(branchOf(sender({ email: 'a@b.com', bucket: 'business', role: 'organization', sensitivity: 'financial' })).key).toBe('finance')
    expect(branchOf(sender({ email: 'a@b.com', bucket: 'personal', role: 'person' })).key).toBe('people')
    expect(branchOf(sender({ email: 'a@b.com', bucket: 'business', role: 'organization' })).key).toBe('providers')
  })
})

describe('buildWorlds', () => {
  const evs: SweepEvent[] = [
    { type: 'shape', ms: 5, messages: 91000, threads: 67000 },
    snapshot([
      sender({ email: 'monika@home.com', bucket: 'personal', role: 'person', replied: true, priority: 9 }),
      sender({ email: 'school@ecole.fr', bucket: 'personal', role: 'organization' }),
      sender({ email: 'doc@clinic.com', bucket: 'personal', role: 'organization', sensitivity: 'sensitive' }),
      sender({ email: 'billing@stripe.com', bucket: 'business', role: 'organization', sensitivity: 'financial' }),
      sender({ email: 'news@promo.com', bucket: 'business', role: 'bulk', bulk: true, noise: true }), // dropped
    ]),
  ]

  it('splits into two worlds and drops noise from the tree', () => {
    const m = buildWorlds(evs)
    expect(m.personal.total).toBe(3) // monika, school, doc
    expect(m.professional.total).toBe(1) // stripe (promo is noise → dropped)
    expect(m.reading).toBe(true)
  })

  it('routes senders into the derived branches', () => {
    const m = buildWorlds(evs)
    const keys = m.personal.branches.map((b) => b.key).sort()
    expect(keys).toEqual(['people', 'private', 'providers'])
    expect(m.professional.branches[0].key).toBe('finance')
  })

  it('depth is honest: header-classified = deepening (2), not deep', () => {
    const m = buildWorlds(evs)
    for (const b of m.personal.branches) expect(b.depth).toBe(2)
  })

  it('depth reaches deep (3) only once bodies are read AND the branch is two-way', () => {
    const withBodies = [...evs, { type: 'done', ms: 200, bodiesRead: 4, senders: (evs[1].senders ?? []) } as SweepEvent]
    const m = buildWorlds(withBodies)
    const people = m.personal.branches.find((b) => b.key === 'people')!
    expect(people.depth).toBe(3) // monika replied → real two-way relationship
    const providers = m.personal.branches.find((b) => b.key === 'providers')!
    expect(providers.depth).toBe(2) // no reply → stays deepening
    expect(m.reading).toBe(false)
  })

  it('uses the LATEST cumulative snapshot, not the first', () => {
    const grown = [
      snapshot([sender({ email: 'a@x.com', bucket: 'business', role: 'organization' })]),
      snapshot([
        sender({ email: 'a@x.com', bucket: 'business', role: 'organization' }),
        sender({ email: 'b@y.com', bucket: 'business', role: 'organization' }),
      ]),
    ]
    expect(buildWorlds(grown).professional.total).toBe(2)
  })
})

describe('buildTicker', () => {
  it('emits one cited find per newly-classified notable sender, newest first', () => {
    const evs = [
      snapshot([sender({ email: 'monika@home.com', bucket: 'personal', role: 'person', replied: true })]),
      snapshot([
        sender({ email: 'monika@home.com', bucket: 'personal', role: 'person', replied: true }),
        sender({ email: 'billing@stripe.com', bucket: 'business', role: 'organization', sensitivity: 'financial' }),
        sender({ email: 'spam@junk.com', bucket: 'business', role: 'bulk', bulk: true, noise: true }), // skipped
      ]),
    ]
    const ticker = buildTicker(evs)
    expect(ticker.map((t) => t.id)).toEqual(['billing@stripe.com', 'monika@home.com']) // newest first, no dupes, no noise
    expect(ticker.find((t) => t.id === 'billing@stripe.com')!.detail).toContain('financial')
    expect(ticker.find((t) => t.id === 'monika@home.com')!.detail).toContain('two-way')
  })
})
