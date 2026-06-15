import { describe, it, expect } from 'vitest'
import { moduleStateOf, canUse, gateCopy, unlockLabel } from './featureGate'
import type { ResolvedModule } from '../api/types'

const mod = (id: string, state: ResolvedModule['state']): ResolvedModule =>
  ({ id, name: id, description: '', entitlementKey: id, ramped: true, cloudOnly: true, state })

const CATALOG = [mod('crm', 'on'), mod('finance', 'soon'), mod('support', 'locked')]

describe('moduleStateOf / canUse', () => {
  it('reads the resolved state for a module id', () => {
    expect(moduleStateOf(CATALOG, 'crm')).toBe('on')
    expect(moduleStateOf(CATALOG, 'support')).toBe('locked')
  })
  it('a module absent from the catalog (OSS-stripped) → undefined', () => {
    expect(moduleStateOf(CATALOG, 'analytics')).toBeUndefined()
    expect(moduleStateOf(undefined, 'crm')).toBeUndefined()
  })
  it('canUse is true ONLY for an on module', () => {
    expect(canUse(CATALOG, 'crm')).toBe(true)
    expect(canUse(CATALOG, 'support')).toBe(false) // locked
    expect(canUse(CATALOG, 'finance')).toBe(false) // soon
    expect(canUse(CATALOG, 'analytics')).toBe(false) // stripped
  })
})

describe('gateCopy', () => {
  it('locked → an upsell', () => {
    expect(gateCopy('locked', 'Finance')).toMatchObject({ upsell: true })
  })
  it('soon → no upsell', () => {
    expect(gateCopy('soon', 'Finance')).toMatchObject({ upsell: false })
    expect(gateCopy('soon', 'Finance').title).toContain('coming soon')
  })
  it('undefined (stripped) → not-available, no upsell', () => {
    const c = gateCopy(undefined, 'Finance')
    expect(c.upsell).toBe(false)
    expect(c.body).toContain('edition')
  })
})

describe('unlockLabel', () => {
  it('names the plan + monthly price', () => {
    expect(unlockLabel({ planId: 'pro', planName: 'Pro', priceCents: 4900 })).toBe('Included in Pro · $49/mo')
  })
  it('omits the price for a contact-us (0) plan', () => {
    expect(unlockLabel({ planId: 'enterprise', planName: 'Enterprise', priceCents: 0 })).toBe('Included in Enterprise')
  })
  it('null when there is no unlocking plan', () => {
    expect(unlockLabel(null)).toBeNull()
    expect(unlockLabel(undefined)).toBeNull()
  })
})
