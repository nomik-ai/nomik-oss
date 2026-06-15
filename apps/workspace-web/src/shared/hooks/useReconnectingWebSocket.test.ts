import { describe, it, expect } from 'vitest'
import { computeBackoffMs, BASE_RECONNECT_MS, MAX_RECONNECT_MS, MAX_ATTEMPTS } from './useReconnectingWebSocket'

describe('computeBackoffMs', () => {
  const noJitter = () => 0
  const maxJitter = () => 1

  it('attempt 1 with no jitter equals BASE', () => {
    expect(computeBackoffMs(1, noJitter)).toBe(BASE_RECONNECT_MS)
  })

  it('doubles each attempt (exponential)', () => {
    expect(computeBackoffMs(1, noJitter)).toBe(BASE_RECONNECT_MS)
    expect(computeBackoffMs(2, noJitter)).toBe(BASE_RECONNECT_MS * 2)
    expect(computeBackoffMs(3, noJitter)).toBe(BASE_RECONNECT_MS * 4)
    expect(computeBackoffMs(4, noJitter)).toBe(BASE_RECONNECT_MS * 8)
  })

  it('caps at MAX_RECONNECT_MS plus jitter', () => {
    expect(computeBackoffMs(20, noJitter)).toBe(MAX_RECONNECT_MS)
    expect(computeBackoffMs(20, maxJitter)).toBe(MAX_RECONNECT_MS + MAX_RECONNECT_MS * 0.25)
  })

  it('jitter is at most 25% of the base for any attempt', () => {
    for (let a = 1; a <= 10; a++) {
      const base = Math.min(BASE_RECONNECT_MS * 2 ** (a - 1), MAX_RECONNECT_MS)
      expect(computeBackoffMs(a, noJitter)).toBe(base)
      expect(computeBackoffMs(a, maxJitter)).toBe(base + base * 0.25)
    }
  })

  it('uses Math.random by default', () => {
    const ms = computeBackoffMs(1)
    expect(ms).toBeGreaterThanOrEqual(BASE_RECONNECT_MS)
    expect(ms).toBeLessThanOrEqual(BASE_RECONNECT_MS * 1.25)
  })
})

describe('reconnect constants', () => {
  it('MAX_ATTEMPTS bounds the retry loop', () => {
    expect(MAX_ATTEMPTS).toBeGreaterThan(0)
    expect(MAX_ATTEMPTS).toBeLessThanOrEqual(20)
  })

  it('BASE < MAX', () => {
    expect(BASE_RECONNECT_MS).toBeLessThan(MAX_RECONNECT_MS)
  })
})
