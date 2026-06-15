// useDocumentTitle is a thin wrapper around useEffect + document.title.
// The interesting logic is the parts → string join. Extracted below as a
// pure function so vitest can verify the join rules without rendering.

import { describe, it, expect } from 'vitest'

function buildTitle(parts: Array<string | number | false | null | undefined>): string {
  return parts
    .filter((p): p is string | number => typeof p === 'string' || typeof p === 'number')
    .map((p) => String(p))
    .filter((p) => p.length > 0)
    .join(' · ')
}

describe('buildTitle (the parts-join used by useDocumentTitle)', () => {
  it('joins string parts with the middot separator', () => {
    expect(buildTitle(['AgentWorkspace', '#general'])).toBe('AgentWorkspace · #general')
  })

  it('preserves a leading count', () => {
    expect(buildTitle(['(3)', 'AgentWorkspace', '#general'])).toBe('(3) · AgentWorkspace · #general')
  })

  it('drops false / null / undefined', () => {
    expect(buildTitle([false, 'AgentWorkspace', null, undefined, '#dev'])).toBe('AgentWorkspace · #dev')
  })

  it('drops empty strings', () => {
    expect(buildTitle(['', 'AgentWorkspace', ''])).toBe('AgentWorkspace')
  })

  it('coerces numbers to strings', () => {
    expect(buildTitle([5, 'AgentWorkspace'])).toBe('5 · AgentWorkspace')
  })

  it('returns empty when nothing renders', () => {
    expect(buildTitle([false, null, undefined])).toBe('')
  })
})
