import { describe, it, expect } from 'vitest'
import { shouldOfferOrg, tippingReason, TEAM_WORKSPACE_TRIGGER, MEMBER_TRIGGER } from './orgTippingPoint'

describe('shouldOfferOrg', () => {
  it('does not fire in the single-workspace world', () => {
    expect(shouldOfferOrg({ teamWorkspaceCount: 1, memberCount: 3, handled: false })).toBe(false)
  })
  it('fires on the 2nd team space', () => {
    expect(shouldOfferOrg({ teamWorkspaceCount: TEAM_WORKSPACE_TRIGGER, memberCount: 1, handled: false })).toBe(true)
  })
  it('fires on a roster crossing the team trigger even in one space', () => {
    expect(shouldOfferOrg({ teamWorkspaceCount: 1, memberCount: MEMBER_TRIGGER, handled: false })).toBe(true)
  })
  it('never fires once handled — a decline is a true no-op', () => {
    expect(shouldOfferOrg({ teamWorkspaceCount: 5, memberCount: 20, handled: true })).toBe(false)
  })
})

describe('tippingReason', () => {
  it('prefers the spaces reason, falls back to team, else null', () => {
    expect(tippingReason({ teamWorkspaceCount: 2, memberCount: 2 })).toBe('spaces')
    expect(tippingReason({ teamWorkspaceCount: 1, memberCount: 9 })).toBe('team')
    expect(tippingReason({ teamWorkspaceCount: 1, memberCount: 1 })).toBeNull()
  })
})
