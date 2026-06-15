import { describe, it, expect } from 'vitest'
import { relativeTime } from './relativeTime'

describe('relativeTime', () => {
  const now = Date.parse('2026-06-11T12:00:00Z')
  it('buckets the elapsed time into compact units', () => {
    expect(relativeTime('2026-06-11T11:59:30Z', now)).toBe('just now') // < 60s
    expect(relativeTime('2026-06-11T11:55:00Z', now)).toBe('5m ago')
    expect(relativeTime('2026-06-11T09:00:00Z', now)).toBe('3h ago')
    expect(relativeTime('2026-06-08T12:00:00Z', now)).toBe('3d ago')
    expect(relativeTime('2026-04-12T12:00:00Z', now)).toBe('2mo ago')
    expect(relativeTime('2024-06-11T12:00:00Z', now)).toBe('2y ago')
  })
  it('clamps a future timestamp to "just now" and returns "" for an unparseable input', () => {
    expect(relativeTime('2026-06-11T12:05:00Z', now)).toBe('just now')
    expect(relativeTime('not-a-date', now)).toBe('')
  })
})
