import { describe, it, expect } from 'vitest'
import { StreamPacer } from './paceStream'

describe('StreamPacer', () => {
  it('returns empty on tick when nothing pushed', () => {
    const p = new StreamPacer({ reducedMotion: false })
    expect(p.tick(0)).toBe('')
    expect(p.size()).toBe(0)
  })

  it('drains a steady stream at approximately the target rate', () => {
    // Push 5 chars every "50ms" of simulated time, 20 iterations. Total: 100 chars over ~1s.
    // Target 80 c/s → expect we drain ~80 chars in the same 1s window, the remainder afterwards.
    const p = new StreamPacer({ reducedMotion: false, targetCharsPerSec: 80 })
    let now = 0
    let out = ''
    for (let i = 0; i < 20; i++) {
      p.push('hello') // 5 chars
      now += 50
      out += p.tick(now)
    }
    // Within the loop we did ~1s of ticks (20 * 50ms). At 80 c/s steady state we drain ~80 chars.
    // Allow ±20% for rounding (cfg.targetCharsPerSec * elapsed / 1000 rounds to int per tick).
    expect(out.length).toBeGreaterThanOrEqual(50)
    expect(out.length).toBeLessThanOrEqual(110)
    // After enough additional ticks, the remainder drains.
    while (p.size() > 0) {
      now += 16
      out += p.tick(now)
    }
    expect(out).toBe('hello'.repeat(20))
  })

  it('catches up on a medium burst without dumping all at once', () => {
    // Push 200 chars, then tick at 16ms intervals. Catch-up math: ceil(tail/20) per tick,
    // never the whole thing. Sequence: 200/20=10, 190/20=9.5→10... Should drain over multiple
    // frames, not one.
    const p = new StreamPacer({ reducedMotion: false, catchUpThreshold: 50, dumpThreshold: 500 })
    p.push('x'.repeat(200))
    const firstTick = p.tick(16)
    expect(firstTick.length).toBeGreaterThan(0)
    expect(firstTick.length).toBeLessThan(200) // didn't dump
    // After 3 more ticks the tail should still have some chars (catch-up takes multiple frames).
    let now = 16
    let drained = firstTick.length
    for (let i = 0; i < 3; i++) {
      now += 16
      drained += p.tick(now).length
    }
    expect(drained).toBeLessThan(200) // still not fully drained after 4 ticks
    // Eventually drains.
    while (p.size() > 0) {
      now += 16
      p.tick(now)
    }
    expect(p.size()).toBe(0)
  })

  it('dumps the whole tail on a huge burst (recovery from network catch-up)', () => {
    const p = new StreamPacer({ reducedMotion: false, dumpThreshold: 500 })
    p.push('y'.repeat(1000))
    const out = p.tick(16)
    expect(out.length).toBe(1000) // whole tail dumped
    expect(p.size()).toBe(0)
  })

  it('flush() returns the remainder and clears the tail', () => {
    const p = new StreamPacer({ reducedMotion: false, targetCharsPerSec: 80 })
    p.push('abcdefghijklmnopqrstuvwxyz') // 26 chars
    const partial = p.tick(16)
    expect(partial.length).toBeGreaterThan(0)
    const rest = p.flush(32)
    expect(partial + rest).toBe('abcdefghijklmnopqrstuvwxyz')
    expect(p.size()).toBe(0)
    expect(p.flush(48)).toBe('') // idempotent
  })

  it('reduced-motion: every tick flushes the whole tail', () => {
    const p = new StreamPacer({ reducedMotion: true })
    p.push('immediate')
    expect(p.tick(16)).toBe('immediate')
    p.push('more')
    expect(p.tick(32)).toBe('more')
  })

  it('caps elapsed time so a paused tab does not dump on resume', () => {
    // Tab paused for "5s" between ticks. Without the cap, n = 80 * 5 = 400 chars in one tick
    // (effectively a dump). With the cap at 100ms, n = 80 * 100 / 1000 = 8 chars.
    const p = new StreamPacer({ reducedMotion: false, targetCharsPerSec: 80, catchUpThreshold: 1000, dumpThreshold: 10_000 })
    p.push('z'.repeat(200))
    p.tick(16) // prime lastTickMs
    const afterPause = p.tick(5_016) // 5s elapsed
    // Without cap: 400 chars. With cap (100ms): 8 chars. We assert it's bounded near the cap math.
    expect(afterPause.length).toBeLessThan(30)
  })
})
