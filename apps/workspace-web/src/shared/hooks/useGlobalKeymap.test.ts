import { describe, it, expect } from 'vitest'
import { matchesCombo, shouldSkipForFocus } from './useGlobalKeymap'

interface MockEvent {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  target?: { tagName?: string; isContentEditable?: boolean } | null
}

function evt(e: MockEvent): KeyboardEvent {
  return {
    key: e.key,
    metaKey: e.metaKey ?? false,
    ctrlKey: e.ctrlKey ?? false,
    shiftKey: e.shiftKey ?? false,
    altKey: e.altKey ?? false,
    target: (e.target ?? null) as EventTarget | null,
  } as KeyboardEvent
}

describe('matchesCombo', () => {
  it('matches a single letter', () => {
    expect(matchesCombo('k', evt({ key: 'k' }))).toBe(true)
    expect(matchesCombo('k', evt({ key: 'K' }))).toBe(true)
    expect(matchesCombo('k', evt({ key: 'j' }))).toBe(false)
  })

  it('mod+key matches metaKey OR ctrlKey', () => {
    expect(matchesCombo('mod+k', evt({ key: 'k', metaKey: true }))).toBe(true)
    expect(matchesCombo('mod+k', evt({ key: 'k', ctrlKey: true }))).toBe(true)
    expect(matchesCombo('mod+k', evt({ key: 'k' }))).toBe(false)
  })

  it('shift+key requires shiftKey', () => {
    expect(matchesCombo('shift+/', evt({ key: '/', shiftKey: true }))).toBe(true)
    expect(matchesCombo('shift+/', evt({ key: '/' }))).toBe(false)
    expect(matchesCombo('/', evt({ key: '/', shiftKey: true }))).toBe(false)
  })

  it('mod+shift+key requires both', () => {
    expect(matchesCombo('mod+shift+m', evt({ key: 'm', metaKey: true, shiftKey: true }))).toBe(true)
    expect(matchesCombo('mod+shift+m', evt({ key: 'm', metaKey: true }))).toBe(false)
  })

  it('escape matches the Escape key without modifiers', () => {
    expect(matchesCombo('escape', evt({ key: 'Escape' }))).toBe(true)
    expect(matchesCombo('escape', evt({ key: 'Escape', metaKey: true }))).toBe(false)
  })

  it('is case-insensitive on the combo string', () => {
    expect(matchesCombo('MOD+K', evt({ key: 'k', metaKey: true }))).toBe(true)
  })
})

describe('shouldSkipForFocus', () => {
  it('returns false when target is null', () => {
    expect(shouldSkipForFocus(evt({ key: 'a', target: null }))).toBe(false)
  })

  it('returns false when target is a non-input element', () => {
    expect(shouldSkipForFocus(evt({ key: 'a', target: { tagName: 'DIV', isContentEditable: false } }))).toBe(false)
  })

  it('returns true when target is INPUT and key is a letter', () => {
    expect(shouldSkipForFocus(evt({ key: 'a', target: { tagName: 'INPUT', isContentEditable: false } }))).toBe(true)
  })

  it('returns true when target is TEXTAREA', () => {
    expect(shouldSkipForFocus(evt({ key: 'a', target: { tagName: 'TEXTAREA', isContentEditable: false } }))).toBe(true)
  })

  it('returns true when target is contenteditable', () => {
    expect(shouldSkipForFocus(evt({ key: 'a', target: { tagName: 'DIV', isContentEditable: true } }))).toBe(true)
  })

  it('returns false on mod-prefixed combo inside an input', () => {
    expect(shouldSkipForFocus(evt({ key: 'k', metaKey: true, target: { tagName: 'INPUT' } }))).toBe(false)
    expect(shouldSkipForFocus(evt({ key: 'k', ctrlKey: true, target: { tagName: 'INPUT' } }))).toBe(false)
  })

  it('returns false on Escape inside an input', () => {
    expect(shouldSkipForFocus(evt({ key: 'Escape', target: { tagName: 'INPUT' } }))).toBe(false)
  })
})
