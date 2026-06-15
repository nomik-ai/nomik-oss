import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { shouldReloadForChunkError, installChunkReloadHandler } from './lazyWithReload'
import { STORAGE_KEYS } from './storageKeys'

// Node test env has no sessionStorage/window — stub Map-backed/minimal ones
// (the module reads them from the global scope at call time, not at load).
class MemStorage {
  private m = new Map<string, string>()
  getItem(k: string) { return this.m.get(k) ?? null }
  setItem(k: string, v: string) { this.m.set(k, String(v)) }
  removeItem(k: string) { this.m.delete(k) }
  clear() { this.m.clear() }
}

const g = globalThis as unknown as { sessionStorage?: Storage; window?: unknown }
let originalStorage: Storage | undefined
let originalWindow: unknown

const reload = vi.fn()
let listeners: Record<string, (e: Event) => void>

beforeEach(() => {
  originalStorage = g.sessionStorage
  originalWindow = g.window
  g.sessionStorage = new MemStorage() as unknown as Storage
  reload.mockClear()
  listeners = {}
  g.window = {
    location: { reload },
    addEventListener: (type: string, fn: (e: Event) => void) => { listeners[type] = fn },
  }
})
afterEach(() => {
  g.sessionStorage = originalStorage
  g.window = originalWindow
})

describe('shouldReloadForChunkError', () => {
  it('allows the first reload and records the timestamp', () => {
    expect(shouldReloadForChunkError(1_000_000)).toBe(true)
    expect(sessionStorage.getItem(STORAGE_KEYS.chunkReloadAt)).toBe('1000000')
  })

  it('blocks a second reload inside the debounce window (genuinely-missing chunk surfaces the error instead of looping)', () => {
    expect(shouldReloadForChunkError(1_000_000)).toBe(true)
    expect(shouldReloadForChunkError(1_005_000)).toBe(false) // +5s, still < 10s
    expect(shouldReloadForChunkError(1_009_999)).toBe(false) // just under 10s
  })

  it('allows another reload after the debounce window (a later deploy in the same tab session)', () => {
    expect(shouldReloadForChunkError(1_000_000)).toBe(true)
    expect(shouldReloadForChunkError(1_010_000)).toBe(true) // +10s
  })

  it('returns false (never loops) when sessionStorage is unavailable', () => {
    g.sessionStorage = undefined
    expect(shouldReloadForChunkError(1_000_000)).toBe(false)
  })
})

describe('installChunkReloadHandler', () => {
  function firePreloadError(): boolean {
    let defaulted = true
    listeners['vite:preloadError']?.({ preventDefault: () => { defaulted = false } } as unknown as Event)
    return defaulted // false === preventDefault() was called
  }

  it('reloads once and calls preventDefault on the first preload error, then stays quiet (debounced — no loop)', () => {
    installChunkReloadHandler()
    expect(firePreloadError()).toBe(false) // preventDefault called
    expect(reload).toHaveBeenCalledTimes(1)

    // A second preload error in the same debounce window must NOT reload again.
    firePreloadError()
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
