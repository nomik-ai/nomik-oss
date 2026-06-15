import { describe, it, expect } from 'vitest'
import { comboParts } from './keyboardGlyphs'

describe('comboParts', () => {
  it('renders mod as ⌘ on macOS', () => {
    expect(comboParts('mod+k', true)).toEqual(['⌘', 'K'])
  })

  it('renders mod as Ctrl off macOS', () => {
    expect(comboParts('mod+k', false)).toEqual(['Ctrl', 'K'])
  })

  it('chains modifiers in order', () => {
    expect(comboParts('mod+shift+k', true)).toEqual(['⌘', '⇧', 'K'])
    expect(comboParts('mod+shift+alt+k', true)).toEqual(['⌘', '⇧', '⌥', 'K'])
  })

  it('renders Escape as Esc', () => {
    expect(comboParts('escape', true)).toEqual(['Esc'])
  })

  it('renders arrow keys as arrow glyphs', () => {
    expect(comboParts('arrowup', true)).toEqual(['↑'])
    expect(comboParts('arrowdown', true)).toEqual(['↓'])
    expect(comboParts('arrowleft', true)).toEqual(['←'])
    expect(comboParts('arrowright', true)).toEqual(['→'])
  })

  it('renders Enter as ↵', () => {
    expect(comboParts('enter', true)).toEqual(['↵'])
  })

  it('uppercases single-char keys', () => {
    expect(comboParts('a', true)).toEqual(['A'])
    expect(comboParts('/', true)).toEqual(['/'])
  })

  it('capitalizes multi-char non-special keys', () => {
    expect(comboParts('home', true)).toEqual(['Home'])
    expect(comboParts('end', true)).toEqual(['End'])
  })

  it('is case-insensitive on the combo string', () => {
    expect(comboParts('MOD+SHIFT+K', true)).toEqual(['⌘', '⇧', 'K'])
  })

  it('trims whitespace around tokens', () => {
    expect(comboParts('mod + k', true)).toEqual(['⌘', 'K'])
  })
})
