import { useCallback, useEffect, useState } from 'react'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { meApi } from '@/features/account/api/meApi'

// Context Genesis (B2) — wizard progress + the owner's steering, persisted per-(user,workspace) so a
// refresh/return resumes the once-only reveal (G8a "returning mid-scan"; `onboarded_at` makes it
// once-only server-side, this restores the local view).
//
// Server-backed (DEEP-AUDIT-2026-06-15 §2.1): the cross-device source of truth is accounts-api
// GET/PUT /v1/me/wizard-state/context-genesis:<wsId>. This is what makes the "confirm your worlds"
// privacy answers (q3 "protect evenings & weekends?", q4 "anything I should never touch?") actually
// reach the server instead of dying in localStorage. localStorage stays as a write-through cache so
// resume is instant + survives offline; the server (when reachable) wins on load.
//
// Steering (G3) is owner intent layered over the live build — it aims compute, never blocks it:
//   · dug      — branches the owner pulled compute to ("dig")
//   · pinned   — branches given sustained budget ("★")
//   · setAside — branches collapsed/deprioritised
// These are UI-side aim today; the engine wiring (a steering signal back to the sweep) is a B4 follow-on.

export type GenesisPhase = 'consent' | 'sweeping' | 'confirm' | 'discover' | 'needs-you' | 'claim' | 'done'

export interface GenesisState {
  phase: GenesisPhase
  consented: boolean
  readonlyGranted: boolean
  dug: string[]
  pinned: string[]
  setAside: string[]
  answers: Record<string, string> // the ≤4 questions (q2 profile · q3 focus/quiet · q4 never-touch)
  claimed: boolean
  startedAt?: string
  completedAt?: string
}

const EMPTY: GenesisState = {
  phase: 'consent', consented: false, readonlyGranted: false,
  dug: [], pinned: [], setAside: [], answers: {}, claimed: false,
}

const keyFor = (userId: string, wsId: string): string => `nomik-context-genesis:${userId}:${wsId}`
const scopeFor = (wsId: string): string => `context-genesis:${wsId}`

function read(userId: string, wsId: string): GenesisState {
  try {
    const raw = localStorage.getItem(keyFor(userId, wsId))
    return raw ? { ...EMPTY, ...(JSON.parse(raw) as Partial<GenesisState>) } : { ...EMPTY }
  } catch { return { ...EMPTY } }
}

function write(userId: string, wsId: string, state: GenesisState): void {
  try { localStorage.setItem(keyFor(userId, wsId), JSON.stringify(state)) } catch { /* private mode — in-memory + server only */ }
}

// Write-through: localStorage (instant/offline) + best-effort PUT to the server (cross-device + the
// answers actually persist). A failed PUT is intentionally swallowed — localStorage holds the value
// and the next change retries.
function persist(userId: string, wsId: string, state: GenesisState): void {
  write(userId, wsId, state)
  void meApi.putWizardState(scopeFor(wsId), state).catch(() => { /* best-effort background sync */ })
}

export interface UseGenesisState {
  state: GenesisState
  ready: boolean
  patch: (partial: Partial<GenesisState>) => void
  toggle: (set: 'dug' | 'pinned' | 'setAside', key: string) => void
  setAnswer: (q: string, value: string) => void
  reset: () => void
}

export function useGenesisState(wsId: string): UseGenesisState {
  const userId = useAuthStore((s) => s.user?.id)
  const [state, setState] = useState<GenesisState>(EMPTY)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    if (!userId || !wsId) { setState(EMPTY); setReady(false); return }
    let cancelled = false
    // 1. Instant local resume — offline-safe, no flash.
    const local = read(userId, wsId)
    if (!local.startedAt) local.startedAt = new Date().toISOString()
    setState(local)
    setReady(true)
    // 2. Reconcile to the server's cross-device truth (best-effort; wins when present).
    void meApi
      .getWizardState<GenesisState>(scopeFor(wsId))
      .then((server) => {
        if (cancelled || !server) return
        const merged: GenesisState = { ...EMPTY, ...server }
        if (!merged.startedAt) merged.startedAt = local.startedAt
        setState(merged)
        write(userId, wsId, merged)
      })
      .catch(() => { /* offline / nothing saved yet → keep local */ })
    return () => { cancelled = true }
  }, [userId, wsId])

  const patch = useCallback((partial: Partial<GenesisState>) => {
    setState((prev) => {
      const next = { ...prev, ...partial }
      if (userId && wsId) persist(userId, wsId, next)
      return next
    })
  }, [userId, wsId])

  const toggle = useCallback((set: 'dug' | 'pinned' | 'setAside', key: string) => {
    setState((prev) => {
      const has = prev[set].includes(key)
      const next = { ...prev, [set]: has ? prev[set].filter((k) => k !== key) : [...prev[set], key] }
      if (userId && wsId) persist(userId, wsId, next)
      return next
    })
  }, [userId, wsId])

  const setAnswer = useCallback((q: string, value: string) => {
    setState((prev) => {
      const next = { ...prev, answers: { ...prev.answers, [q]: value } }
      if (userId && wsId) persist(userId, wsId, next)
      return next
    })
  }, [userId, wsId])

  const reset = useCallback(() => {
    const fresh: GenesisState = { ...EMPTY, startedAt: new Date().toISOString() }
    if (userId && wsId) {
      localStorage.removeItem(keyFor(userId, wsId))
      persist(userId, wsId, fresh)
    }
    setState(fresh)
  }, [userId, wsId])

  return { state, ready, patch, toggle, setAnswer, reset }
}
