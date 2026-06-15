// 🟦 PRESENTATION LAYER — personal scope (/v1/me/*) client.
//
// Backend: services/accounts-api/src/presentation/routes/meRoutes.ts
//   GET    /v1/me/context-default                     (auth) — D45 personal default
//   PUT    /v1/me/context-default                     (auth)
//   POST   /v1/me/export-personal                     (auth) — D16 destructive primitive
//   POST   /v1/me/erase-personal                      (auth) — D16 destructive primitive
//
// Per D45: a member may set a personal default ContextPrefs they carry into
// new workspaces. Per-workspace prefs (also D45) override the personal default.
// Per D16 human-only floor: erase + export are typed-confirm gated.

import { authApiClient } from '@/shared/api/client'
import type { LocalePrefs } from '@/shared/intl/types'

export type { LocalePrefs }

// Shape mirrors @nomik/platform/context-prefs (kept local so we don't pull the
// whole platform package into the FE).
export interface ContextPrefs {
  detail: 'low' | 'medium' | 'high'
  altitude: 'self' | 'squad' | 'org'
  modality: 'summary' | 'inline' | 'digest'
  quietHours?: { from: string; to: string } | null
  focusWindows?: Array<{ label: string; from: string; to: string }>
  autonomyDial?: number  // 0..1, optional personal preference
  personalDefault?: boolean
}

export const meApi = {
  getContextDefault: async (): Promise<ContextPrefs | null> => {
    const res = await authApiClient.get('/v1/me/context-default')
    const body = res.data?.data ?? res.data
    return (body?.context_default ?? body?.contextDefault ?? null) as ContextPrefs | null
  },

  putContextDefault: async (prefs: ContextPrefs): Promise<ContextPrefs> => {
    const res = await authApiClient.put('/v1/me/context-default', { context_default: prefs })
    const body = res.data?.data ?? res.data
    return (body?.context_default ?? body?.contextDefault ?? prefs) as ContextPrefs
  },

  // D-LOC-3 — personal locale preference (locale + timezone + working currency). NULL ⇒ no explicit
  // preference saved (the client falls back to browser-detected values). See LOCALIZATION-CURRENCY-DATE.md.
  getLocale: async (): Promise<LocalePrefs | null> => {
    const res = await authApiClient.get('/v1/me/locale')
    const body = res.data?.data ?? res.data
    return (body?.locale_prefs ?? null) as LocalePrefs | null
  },

  putLocale: async (prefs: LocalePrefs): Promise<LocalePrefs> => {
    const res = await authApiClient.put('/v1/me/locale', { locale_prefs: prefs })
    const body = res.data?.data ?? res.data
    return (body?.locale_prefs ?? prefs) as LocalePrefs
  },

  // DEEP-AUDIT-2026-06-15 §2.1 — per-user wizard resume state (onboarding + per-workspace
  // context-genesis), so a refresh / device-switch resumes and the Genesis privacy answers reach the
  // server instead of dying in localStorage. scope = 'onboarding' | 'context-genesis:<wsId>'. null ⇒
  // no saved state for this scope yet.
  getWizardState: async <T = Record<string, unknown>>(scope: string): Promise<T | null> => {
    const res = await authApiClient.get(`/v1/me/wizard-state/${encodeURIComponent(scope)}`)
    const body = res.data?.data ?? res.data
    return (body?.wizard_state ?? null) as T | null
  },

  putWizardState: async <T = Record<string, unknown>>(scope: string, state: T): Promise<T | null> => {
    const res = await authApiClient.put(`/v1/me/wizard-state/${encodeURIComponent(scope)}`, { wizard_state: state })
    const body = res.data?.data ?? res.data
    return (body?.wizard_state ?? state) as T | null
  },

  exportPersonal: async (): Promise<unknown> => {
    const res = await authApiClient.post('/v1/me/export-personal')
    return res.data?.data ?? res.data
  },

  erasePersonal: async (): Promise<void> => {
    await authApiClient.post('/v1/me/erase-personal')
  },
}
