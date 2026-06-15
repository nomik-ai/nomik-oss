import { useSyncExternalStore } from 'react'
import { STORAGE_KEYS } from '@/shared/lib/storageKeys'

// Operator's sidebar layout prefs (persisted) — section order (drag-to-reorder), which sections are
// collapsed, and which have their list expanded past the "show N more" cap. A tiny external store
// like useThreadReads so the sidebar stays in sync without prop-drilling, and the
// layout survives a refresh.
const KEY = STORAGE_KEYS.sidebarPrefs
const DEFAULT_ORDER = ['dms', 'groups', 'threads', 'traces']
const DEFAULT_COLLAPSED: Record<string, boolean> = { traces: true } // only Traces (observability) starts folded; DMs/Groups/Threads open
// Bump to re-apply DEFAULT_COLLAPSED over saved prefs that predate it — early testers accumulated a
// collapsed map with extra sections folded; this resets the COLLAPSE state once (order/expanded kept)
// so everyone lands on "open by default except Traces". Subsequent toggles persist with this version.
const PREFS_VERSION = 2

interface Prefs {
  order: string[]
  collapsed: Record<string, boolean>
  expanded: Record<string, boolean> // "show all" per section (false/absent = capped)
}

function load(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(KEY) || '{}')
    // Pre-version saved state → reset collapse to the default (only Traces folded) one time.
    const collapsed = p.v === PREFS_VERSION && p.collapsed && typeof p.collapsed === 'object'
      ? p.collapsed
      : { ...DEFAULT_COLLAPSED }
    return {
      order: Array.isArray(p.order) ? p.order : [...DEFAULT_ORDER],
      collapsed,
      expanded: p.expanded && typeof p.expanded === 'object' ? p.expanded : {},
    }
  } catch {
    return { order: [...DEFAULT_ORDER], collapsed: { ...DEFAULT_COLLAPSED }, expanded: {} }
  }
}

let state: Prefs = load()
const listeners = new Set<() => void>()

function commit(next: Prefs) {
  state = next
  try { localStorage.setItem(KEY, JSON.stringify({ v: PREFS_VERSION, ...state })) } catch { /* private mode */ }
  listeners.forEach((l) => l())
}

export function setSectionOrder(order: string[]) {
  commit({ ...state, order })
}

export function toggleSection(key: string) {
  commit({ ...state, collapsed: { ...state.collapsed, [key]: !state.collapsed[key] } })
}

export function setSectionExpanded(key: string, value: boolean) {
  commit({ ...state, expanded: { ...state.expanded, [key]: value } })
}

const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useSidebarPrefs(): Prefs {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

// Reconcile a saved order with the set of sections that actually exist now: keep saved positions for
// known keys, append any new keys at the end. Pure — so the sidebar can render deterministically.
export function orderedSections(saved: string[], canonical: string[]): string[] {
  const known = saved.filter((k) => canonical.includes(k))
  const missing = canonical.filter((k) => !known.includes(k))
  return [...known, ...missing]
}
