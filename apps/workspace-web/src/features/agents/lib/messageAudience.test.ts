import { describe, it, expect } from 'vitest'
import { canViewMessage, chipLabel, isScoped, isScopedHidden, scopedLockLabel, type ScopeTarget } from './messageAudience'
import type { ChatMessage } from '../types'

// The FE mirror must match the canonical @nomik/platform matrix EXACTLY (the same edges the
// server's can-view-message-test + the in-sandbox mirror assert). Keep the three in lockstep.
const scoped = (visibleTo: string[]): Pick<ChatMessage, 'from' | 'audience'> =>
  ({ from: 'agent-oracle', audience: { mode: 'scoped', visibleTo, reason: 'r' } })

describe('canViewMessage (FE mirror)', () => {
  const cases: Array<[string | undefined, Pick<ChatMessage, 'from' | 'audience'>, boolean]> = [
    // channel-wide / pre-spec ⇒ visible to anyone
    ['anyone', { from: 'y' }, true],
    [undefined, { from: 'y' }, true],
    ['x', { from: 'y', audience: { mode: 'channel', visibleTo: [] } }, true],
    // scoped ⇒ only a party (or the author)
    ['agent-oracle', scoped(['agent-oracle', 'p-alice']), true],
    ['p-alice', scoped(['agent-oracle', 'p-alice']), true],
    ['agent-oracle', scoped(['p-alice']), true], // author safety-net
    ['p-mallory', scoped(['agent-oracle', 'p-alice']), false], // THE exfil case
    [undefined, scoped(['p-alice']), false],
    // corrupt scoped rows fail CLOSED
    ['x', { from: 'y', audience: { mode: 'scoped', visibleTo: 'x' as unknown as string[] } }, false],
    ['x', { from: 'y', audience: { mode: 'scoped', visibleTo: [] } }, false],
  ]
  it('matches the canonical visibility matrix', () => {
    for (const [viewer, msg, expected] of cases) {
      expect(canViewMessage(viewer, msg), `viewer=${viewer} msg=${JSON.stringify(msg)}`).toBe(expected)
    }
  })
})

describe('isScoped / isScopedHidden', () => {
  it('isScoped is true only for scoped rows', () => {
    expect(isScoped({ from: 'y' })).toBe(false)
    expect(isScoped(scoped(['p-alice']))).toBe(true)
  })
  it('isScopedHidden is true only when scoped AND the viewer cannot see it', () => {
    expect(isScopedHidden('p-alice', scoped(['p-alice']))).toBe(false) // recipient
    expect(isScopedHidden('p-mallory', scoped(['p-alice']))).toBe(true) // the redacted placeholder
    expect(isScopedHidden('p-mallory', { from: 'y' })).toBe(false) // channel-wide
  })
})

describe('scopedLockLabel', () => {
  it('"Only you can see this" when the viewer is the sole human party', () => {
    // [author agent, viewer] → 0 others
    expect(scopedLockLabel('p-alice', scoped(['agent-oracle', 'p-alice']))).toBe('Only you can see this')
  })
  it('counts other parties without naming them', () => {
    expect(scopedLockLabel('p-alice', scoped(['agent-oracle', 'p-alice', 'p-bob']))).toBe('Only you and 1 other can see this')
    expect(scopedLockLabel('p-alice', scoped(['agent-oracle', 'p-alice', 'p-bob', 'p-cara']))).toBe('Only you and 2 others can see this')
  })
})

describe('chipLabel (composer scope-picker, frame 08)', () => {
  const targets: ScopeTarget[] = [
    { id: 'agent-oracle', label: 'Nomik', kind: 'agent' },
    { id: 'p-bob', label: 'Bob', kind: 'human' },
  ]
  it('the three picker states: Everyone / Only you / named single', () => {
    expect(chipLabel(null, targets)).toBe('Everyone')
    expect(chipLabel(new Set(), targets)).toBe('Only you')
    expect(chipLabel(new Set(['agent-oracle']), targets)).toBe('You + Nomik')
  })
  it('counts beyond one target; unknown ids fall back without crashing', () => {
    expect(chipLabel(new Set(['agent-oracle', 'p-bob']), targets)).toBe('You + 2 others')
    expect(chipLabel(new Set(['ghost']), targets)).toBe('You + 1 other')
  })
})
