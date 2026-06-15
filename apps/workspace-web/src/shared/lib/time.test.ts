import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isSameDay, dayLabel, timeAgo, shouldGroup } from './time'

const NOW = new Date(2026, 4, 21, 12, 0, 0) // local 2026-05-21 12:00
const base = NOW.getTime()
const at = (msFromNow: number) => new Date(base + msFromNow).toISOString()

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW) })
afterEach(() => { vi.useRealTimers() })

describe('isSameDay', () => {
  it('is true within a day, false across days', () => {
    expect(isSameDay(new Date(2026, 4, 21, 0, 1), new Date(2026, 4, 21, 23, 59))).toBe(true)
    expect(isSameDay(new Date(2026, 4, 21, 23, 59), new Date(2026, 4, 22, 0, 1))).toBe(false)
  })
})

describe('dayLabel', () => {
  it('labels today and yesterday by name', () => {
    expect(dayLabel(NOW)).toBe('Today')
    expect(dayLabel(new Date(2026, 4, 20, 9, 0))).toBe('Yesterday')
  })
  it('labels older days with a date (not Today/Yesterday)', () => {
    const label = dayLabel(new Date(2026, 4, 18, 9, 0))
    expect(label).not.toBe('Today')
    expect(label).not.toBe('Yesterday')
    expect(label.length).toBeGreaterThan(0)
  })
})

describe('timeAgo', () => {
  it('uses compact relative units under a day', () => {
    expect(timeAgo(at(-2_000))).toBe('now')
    expect(timeAgo(at(-30_000))).toBe('30s')
    expect(timeAgo(at(-5 * 60_000))).toBe('5m')
    expect(timeAgo(at(-2 * 3_600_000))).toBe('2h')
  })
  it('falls back to a date past 24h', () => {
    const label = timeAgo(at(-48 * 3_600_000))
    expect(label).not.toMatch(/^(now|\d+[smh])$/)
  })
})

describe('shouldGroup', () => {
  const msg = (from: string, msFromNow: number) => ({ from, timestamp: at(msFromNow) })
  it('returns false with no previous message', () => {
    expect(shouldGroup(undefined, msg('a', 0))).toBe(false)
  })
  it('groups same author within the 5-minute window on the same day', () => {
    expect(shouldGroup(msg('a', 0), msg('a', 60_000))).toBe(true)
  })
  it('does not group different authors', () => {
    expect(shouldGroup(msg('a', 0), msg('b', 60_000))).toBe(false)
  })
  it('does not group beyond the window', () => {
    expect(shouldGroup(msg('a', 0), msg('a', 6 * 60_000))).toBe(false)
  })
  it('does not group across days', () => {
    const prev = { from: 'a', timestamp: new Date(2026, 4, 20, 23, 59).toISOString() }
    const cur = { from: 'a', timestamp: new Date(2026, 4, 21, 0, 1).toISOString() }
    expect(shouldGroup(prev, cur)).toBe(false)
  })
})
