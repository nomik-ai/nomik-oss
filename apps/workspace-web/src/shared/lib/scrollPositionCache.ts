// Per-key scroll-position memory for the chat transcript (and any other
// StickyList consumer that opts in). Backed by sessionStorage so the
// position is per-tab (not shared across windows) and dies with the tab
// — desktop chat apps behave the same way.
//
// LRU-capped at 128 keys per ASK-9 — a heavy workspace has 80+ channels,
// 128 leaves room for DMs + a few thread roots. ~64KB sessionStorage
// budget at 500 bytes/entry, well under the 5MB quota.

const STORAGE_KEY = 'agentChat.scrollPositions'
const MAX_ENTRIES = 128

interface Entry {
  scrollTop: number
  // LRU recency tick — bumped on every read/write; entries with the smallest
  // tick get evicted when MAX_ENTRIES is hit.
  tick: number
}

let cache: Record<string, Entry> | null = null
let nextTick = 1

function load(): Record<string, Entry> {
  if (cache) return cache
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object') {
      cache = parsed as Record<string, Entry>
      for (const e of Object.values(cache)) if (typeof e?.tick === 'number' && e.tick >= nextTick) nextTick = e.tick + 1
      return cache
    }
  } catch { /* private mode / corrupted JSON */ }
  cache = {}
  return cache
}

function persist(): void {
  if (!cache) return
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(cache)) } catch { /* quota or private mode */ }
}

function evictIfNeeded(c: Record<string, Entry>): void {
  const keys = Object.keys(c)
  if (keys.length <= MAX_ENTRIES) return
  // Sort by ascending tick; drop the oldest until under cap. Doing this in a
  // single sort beats N calls to find-min for any realistic cap.
  const sorted = keys.sort((a, b) => c[a].tick - c[b].tick)
  for (let i = 0; i < sorted.length - MAX_ENTRIES; i++) delete c[sorted[i]]
}

export function readScrollPosition(key: string): number | undefined {
  const c = load()
  const entry = c[key]
  if (!entry) return undefined
  entry.tick = nextTick++ // touch — LRU
  persist()
  return entry.scrollTop
}

export function writeScrollPosition(key: string, scrollTop: number): void {
  const c = load()
  c[key] = { scrollTop, tick: nextTick++ }
  evictIfNeeded(c)
  persist()
}

export function clearScrollPositions(): void {
  cache = {}
  try { sessionStorage.removeItem(STORAGE_KEY) } catch { /* noop */ }
}

// Test-only helpers — vitest reaches in to swap storage.
export const _internals = { MAX_ENTRIES, STORAGE_KEY }
