import { describe, it, expect } from 'vitest'
import { agentColor, colorFor, initials, OPERATOR_COLOR } from './identity'
import { getOperatorId } from '@/features/auth/operator'
import { useAuthStore } from '@/features/auth/stores/authStore'

// Persona-1..7 are the canonical CSS-var slots (see tokens.css §persona block
// + identity.ts NAME_INDEX). T5 reassignment: 1 cyan, 2 teal, 3 indigo,
// 4 magenta (RESERVED — overlaps --consequential, skipped from hash rotation),
// 5 amber, 6 purple, 7 green. Nomik pins to persona-1 (cyan) to match brand.
const SLOT = (n: number) => `var(--persona-${n + 1})`
const LIGHT_FG = 'var(--gray-100)'

describe('agentColor', () => {
  it('gives the catalog personas their assigned persona-* slots', () => {
    expect(agentColor('oracle').bg).toBe(SLOT(0))  // cyan — pinned brand-aligned
    expect(agentColor('atlas').bg).toBe(SLOT(5))   // purple
    expect(agentColor('devin').bg).toBe(SLOT(0))   // cyan
    expect(agentColor('piper').bg).toBe(SLOT(4))   // amber
    expect(agentColor('quinn').bg).toBe(SLOT(6))   // green
  })

  it('never assigns persona-4 (magenta) through hash rotation', () => {
    // Magenta is reserved for --consequential. Sweep many hash inputs and
    // confirm none land on var(--persona-4).
    for (let i = 0; i < 200; i++) {
      expect(agentColor(`agent-${i}`).bg).not.toBe(SLOT(3))
    }
  })

  it('is case-insensitive and whitespace-trimmed', () => {
    expect(agentColor('  ATLAS  ')).toEqual(agentColor('atlas'))
  })

  it('is deterministic for unknown ids (same input → same color)', () => {
    expect(agentColor('agent-7f3a')).toEqual(agentColor('agent-7f3a'))
    expect(agentColor('Foo')).toEqual(agentColor('foo'))
  })

  it('returns a complete color triple', () => {
    const c = agentColor('atlas')
    expect(c.bg).toBe(SLOT(5))   // T5: atlas → persona-6 (purple)
    expect(c.fg).toBe(LIGHT_FG)
    // accent is the brightened HSL computed from PERSONA_HSL (kept literal so
    // ColorMix lookups don't need a DOM to resolve). Purple persona = h 273.
    expect(c.accent).toMatch(/^hsl\(273 95% \d+%\)$/)
  })

  it('cycles unknown ids through the 6-color rotation (skips magenta)', () => {
    const palette = new Set<string>()
    for (let i = 0; i < 30; i++) palette.add(agentColor(`agent-${i}`).bg)
    expect(palette.size).toBeLessThanOrEqual(6)   // rotation is 6 (skips persona-4)
    expect(palette.size).toBeGreaterThan(1)
  })
})

describe('colorFor', () => {
  it('uses the dedicated operator color', () => {
    useAuthStore.setState({ user: { id: 'user-42', email: 'op@example.com', display_name: 'Op', role: 'user' } })
    expect(colorFor(getOperatorId())).toEqual(OPERATOR_COLOR)
  })
  it('colors agents by name when given, else by id', () => {
    expect(colorFor('id-123', 'Atlas')).toEqual(agentColor('Atlas'))
    expect(colorFor('atlas')).toEqual(agentColor('atlas'))
  })
})

describe('initials', () => {
  it('takes the first letter of two parts (space/._- separated)', () => {
    expect(initials('foo bar')).toBe('FB')
    expect(initials('foo.bar')).toBe('FB')
    expect(initials('foo_bar')).toBe('FB')
    expect(initials('foo-bar')).toBe('FB')
  })
  it('takes the first two letters of a single token', () => {
    expect(initials('Atlas')).toBe('AT')
    expect(initials('x')).toBe('X')
  })
  it('falls back to ? for empty input', () => {
    expect(initials('')).toBe('?')
    expect(initials('   ')).toBe('?')
  })
})
