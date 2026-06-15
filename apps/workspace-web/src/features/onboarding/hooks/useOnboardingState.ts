import { useCallback, useEffect, useState } from 'react'
import { useAuthStore } from '@/features/auth/stores/authStore'
import { meApi } from '@/features/account/api/meApi'
import type { AutonomyPosture } from '@/features/autonomy/types'

// Wizard progress, persisted per-user so a refresh/return resumes where the user left off (a wizard
// you have to restart from scratch is hostile).
//
// Server-backed (DEEP-AUDIT-2026-06-15 §2.1): the cross-device source of truth is accounts-api
// GET/PUT /v1/me/wizard-state/onboarding. localStorage is kept as a write-through cache so resume is
// instant + survives offline; the server (when reachable) wins on load. Same interface as before, so
// no call-site changes.
const SCOPE = 'onboarding'

export interface OnboardingState {
  step: number
  workspaceId?: string
  /** D26 magic input — the one-line business description; drives the squad proposal + the goal draft. */
  description?: string
  templateId?: string
  autonomyPosture?: AutonomyPosture
  firstGoal?: string
  /** A durable goal row landed on the Goals surface (the primary seed artifact). */
  firstGoalSeeded?: boolean
  /** The goal text also dropped into #general for the Oracle to triage (best-effort). */
  firstGoalPosted?: boolean
  firstGoalChannelId?: string
  startedAt?: string
  completedAt?: string
}

const EMPTY: OnboardingState = { step: 0 }
const keyFor = (userId: string): string => `nomik-onboarding:${userId}`

function read(userId: string): OnboardingState {
  try {
    const raw = localStorage.getItem(keyFor(userId))
    if (!raw) return { ...EMPTY }
    return { ...EMPTY, ...(JSON.parse(raw) as Partial<OnboardingState>) }
  } catch {
    return { ...EMPTY }
  }
}

function write(userId: string, state: OnboardingState): void {
  try {
    localStorage.setItem(keyFor(userId), JSON.stringify(state))
  } catch {
    /* quota or private-mode — wizard still works in-memory + on the server */
  }
}

// Write-through: localStorage (instant/offline) + best-effort PUT to the server (cross-device). A
// failed PUT is intentionally swallowed — localStorage holds the value and the next patch retries.
function persist(userId: string, state: OnboardingState): void {
  write(userId, state)
  void meApi.putWizardState(SCOPE, state).catch(() => { /* best-effort background sync */ })
}

export interface UseOnboardingState {
  state: OnboardingState
  ready: boolean
  patch: (partial: Partial<OnboardingState>) => void
  setStep: (step: number) => void
  complete: () => void
  reset: () => void
}

export function useOnboardingState(): UseOnboardingState {
  const userId = useAuthStore((s) => s.user?.id)
  const [state, setState] = useState<OnboardingState>(EMPTY)
  const [ready, setReady] = useState(false)

  // Load once per user (handles auth changes within the same SPA session too).
  useEffect(() => {
    if (!userId) {
      setState(EMPTY)
      setReady(false)
      return
    }
    let cancelled = false
    // 1. Instant local resume — offline-safe, no flash.
    const local = read(userId)
    if (!local.startedAt) local.startedAt = new Date().toISOString()
    setState(local)
    setReady(true)
    // 2. Reconcile to the server's cross-device truth (best-effort; wins when present).
    void meApi
      .getWizardState<OnboardingState>(SCOPE)
      .then((server) => {
        if (cancelled || !server) return
        const merged: OnboardingState = { ...EMPTY, ...server }
        if (!merged.startedAt) merged.startedAt = local.startedAt
        setState(merged)
        write(userId, merged)
      })
      .catch(() => { /* offline / nothing saved yet → keep local */ })
    return () => { cancelled = true }
  }, [userId])

  const patch = useCallback(
    (partial: Partial<OnboardingState>) => {
      setState((prev) => {
        const next = { ...prev, ...partial }
        if (userId) persist(userId, next)
        return next
      })
    },
    [userId]
  )

  const setStep = useCallback((step: number) => patch({ step }), [patch])

  const complete = useCallback(() => patch({ completedAt: new Date().toISOString() }), [patch])

  const reset = useCallback(() => {
    const fresh: OnboardingState = { ...EMPTY, startedAt: new Date().toISOString() }
    if (userId) {
      localStorage.removeItem(keyFor(userId))
      persist(userId, fresh)
    }
    setState(fresh)
  }, [userId])

  return { state, ready, patch, setStep, complete, reset }
}
