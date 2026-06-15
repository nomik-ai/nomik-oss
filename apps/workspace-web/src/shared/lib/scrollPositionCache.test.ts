import { describe, it, expect, beforeEach } from 'vitest'
import { readScrollPosition, writeScrollPosition, clearScrollPositions, _internals } from './scrollPositionCache'

beforeEach(() => {
  clearScrollPositions()
})

describe('scrollPositionCache', () => {
  it('returns undefined for an unknown key', () => {
    expect(readScrollPosition('channel:nope')).toBeUndefined()
  })

  it('round-trips a single write/read', () => {
    writeScrollPosition('channel:a', 420)
    expect(readScrollPosition('channel:a')).toBe(420)
  })

  it('overwrites a previous write', () => {
    writeScrollPosition('channel:a', 100)
    writeScrollPosition('channel:a', 200)
    expect(readScrollPosition('channel:a')).toBe(200)
  })

  it('persists between read/write calls (LRU bump)', () => {
    writeScrollPosition('channel:a', 1)
    writeScrollPosition('channel:b', 2)
    expect(readScrollPosition('channel:a')).toBe(1)
    expect(readScrollPosition('channel:b')).toBe(2)
  })

  it(`evicts oldest entries past MAX_ENTRIES (${_internals.MAX_ENTRIES})`, () => {
    for (let i = 0; i < _internals.MAX_ENTRIES + 5; i++) {
      writeScrollPosition(`channel:${i}`, i * 10)
    }
    // First 5 keys should be evicted; the rest survive.
    expect(readScrollPosition('channel:0')).toBeUndefined()
    expect(readScrollPosition('channel:4')).toBeUndefined()
    expect(readScrollPosition('channel:5')).toBe(50)
    expect(readScrollPosition(`channel:${_internals.MAX_ENTRIES + 4}`)).toBe((_internals.MAX_ENTRIES + 4) * 10)
  })

  it('reads touch LRU order — a recent read protects an old key from eviction', () => {
    writeScrollPosition('channel:old-but-loved', 999)
    // Fill the cache so the next write triggers eviction.
    for (let i = 0; i < _internals.MAX_ENTRIES - 1; i++) {
      writeScrollPosition(`channel:bulk-${i}`, i)
    }
    // Touch the loved key NOW so its tick beats `channel:bulk-0` (the oldest write).
    readScrollPosition('channel:old-but-loved')
    // One more write tips us over capacity. `channel:bulk-0` should be the eviction victim.
    writeScrollPosition('channel:new', -1)
    expect(readScrollPosition('channel:old-but-loved')).toBe(999) // protected by the read
    expect(readScrollPosition('channel:bulk-0')).toBeUndefined()  // oldest unread → evicted
  })

  it('clearScrollPositions wipes everything', () => {
    writeScrollPosition('channel:a', 1)
    writeScrollPosition('channel:b', 2)
    clearScrollPositions()
    expect(readScrollPosition('channel:a')).toBeUndefined()
    expect(readScrollPosition('channel:b')).toBeUndefined()
  })
})
