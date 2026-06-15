import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import {
  memberContextApi,
  type MemberContextModelRow,
  type MemberRow,
} from '../api/memberContextApi'
import { toBackend } from '../api/prefsMapper'
import { getOperatorId, getOperatorLabel } from '@/features/auth/operator'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import {
  publishMemberContextChange,
  useMemberContextBroadcast,
} from '../lib/memberContextBroadcast'
import type {
  MemberContext,
  MemberPreferences,
  MemberProfile,
  OracleModel,
} from '../types'
import type { ContextPrefs } from '@nomik/platform'

// Defaults for an unwritten ContextPrefs row — the backend stores `{}::jsonb`
// for a fresh membership (migration 010), so the UI needs concrete defaults
// to render the dial before the operator saves anything. These match the
// product defaults in PRODUCT-MEMBER-CONTEXT.md §3.
const DEFAULT_PREFERENCES: MemberPreferences = {
  detail: 'medium',
  altitude: 'squad',
  modality: 'summary',
  quietHours: null,
  focusWindows: [],
  autonomyDial: 0.5,
  personalDefault: false,
}

// Inverse of toBackend(): autonomy_dial enum → numeric centre of band,
// quiet_hours[0] → single UI range, focus_windows deduped back into the
// label-less list. Fields the backend doesn't carry (personalDefault) come
// from the caller.
function fromBackend(prefs: ContextPrefs): Omit<MemberPreferences, 'personalDefault'> {
  const dial =
    prefs.autonomy_dial === 'low' ? 0.16 :
    prefs.autonomy_dial === 'high' ? 0.83 :
    prefs.autonomy_dial === 'tuned' ? 0.5 :
    DEFAULT_PREFERENCES.autonomyDial
  const quiet = prefs.quiet_hours?.[0]
  const seen = new Set<string>()
  const focus: MemberPreferences['focusWindows'] = []
  for (const w of prefs.focus_windows ?? []) {
    const k = `${w.start}-${w.end}`
    if (seen.has(k)) continue
    seen.add(k)
    focus.push({ from: w.start, to: w.end })
  }
  return {
    detail: prefs.detail_level ?? DEFAULT_PREFERENCES.detail,
    altitude: prefs.altitude && prefs.altitude !== 'auto' ? prefs.altitude : DEFAULT_PREFERENCES.altitude,
    modality: prefs.modality ?? DEFAULT_PREFERENCES.modality,
    quietHours: quiet ? { from: quiet.start, to: quiet.end } : null,
    focusWindows: focus,
    autonomyDial: dial,
  }
}

function uiRoleFromMembership(m: MemberRow | null): MemberProfile['role'] {
  if (!m) return 'member'
  return m.role === 'owner' ? 'founder' : m.role === 'admin' ? 'lead' : 'member'
}

// Defensive parse of the member-context engine's `current_model.model` JSON
// blob. Every field is optional — the WS7 inference loop authors this row,
// and shape drift while it iterates shouldn't crash the page.
function extractOracleModel(row: MemberContextModelRow | null): OracleModel {
  const m = (row?.model ?? {}) as Partial<OracleModel>
  return {
    patterns: Array.isArray(m.patterns) ? m.patterns : [],
    cadence: typeof m.cadence === 'string' ? m.cadence : '',
    recurringBlockers: Array.isArray(m.recurringBlockers) ? m.recurringBlockers : [],
    mutedTopics: Array.isArray(m.mutedTopics) ? m.mutedTopics : [],
    raisedAltitudes: Array.isArray(m.raisedAltitudes) ? m.raisedAltitudes : [],
  }
}

const KEY = (workspaceId: string) => ['member-context', workspaceId] as const

export function useMemberContext() {
  const workspaceId = useActiveWorkspaceId()
  // Subscribe once per consumer so a sibling tab's dial PUT invalidates here
  // without waiting for staleTime / window focus.
  useMemberContextBroadcast()
  return useQuery({
    enabled: !!workspaceId,
    queryKey: KEY(workspaceId ?? ''),
    queryFn: async (): Promise<MemberContext> => {
      if (!workspaceId) throw new Error('No active workspace')
      const userId = getOperatorId()
      const fallbackName = getOperatorLabel() || 'You'

      const [myContext, personalDefault, members] = await Promise.all([
        memberContextApi.getMyContext(workspaceId),
        // personalDefault is cosmetic (just a boolean badge) → tolerate its absence.
        memberContextApi.getPersonalDefault().catch(() => null),
        // listMembers is load-bearing: the caller's OWN role is derived solely from
        // their row here (uiRoleFromMembership). Swallowing a failure to [] used to
        // resolve self=null → role 'member', silently demoting an owner/admin and
        // gating their owner-only actions on a transient error. Let it propagate so the
        // query fails honestly (consumers show an error+retry / fall back to non-owner)
        // instead of confidently rendering the wrong role.
        memberContextApi.listMembers(workspaceId),
      ])

      // accounts-api's /v1/auth/me returns User.id == user_id; the canonical
      // member id is `principal_id` on the matched workspace_members row.
      const self = members.find((m) => m.userId === userId) ?? null

      return {
        profile: {
          memberId: self?.principalId ?? myContext.principal_id,
          displayName: self?.displayName?.trim() || fallbackName,
          role: uiRoleFromMembership(self),
        },
        preferences: {
          ...fromBackend(myContext.context_prefs),
          personalDefault: personalDefault !== null,
        },
        oracle: extractOracleModel(myContext.current_model),
        onboardedAt: myContext.onboarded_at ?? null,
      }
    },
  })
}

// gaps/12 A1 — dismiss the starter-context card = stamp myself oriented. Idempotent
// server-side (COALESCE keeps the first moment); optimistic so the card leaves instantly.
export function useMarkOnboarded() {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const queryKey = KEY(workspaceId ?? '')
  return useMutation({
    meta: { silentError: true },
    onMutate: async () => {
      if (!workspaceId) return { previous: undefined }
      await qc.cancelQueries({ queryKey })
      const previous = qc.getQueryData<MemberContext>(queryKey)
      if (previous) qc.setQueryData<MemberContext>(queryKey, { ...previous, onboardedAt: new Date().toISOString() })
      return { previous }
    },
    mutationFn: async () => {
      if (!workspaceId) throw new Error('No active workspace')
      return memberContextApi.markOnboarded(workspaceId)
    },
    onError: (_err, _v, ctx) => {
      // Roll back silently — the card re-appearing IS the feedback; a transient blip
      // just means they dismiss again.
      if (ctx?.previous) qc.setQueryData<MemberContext>(queryKey, ctx.previous)
    },
    onSuccess: () => qc.invalidateQueries({ queryKey }),
  })
}

// D45 dial → backend. Optimistic update so the slider/pill snaps to the new
// value the instant the user lets go; onError restores. personalDefault is
// per-principal (accounts-api) and forks; everything else is per-workspace.
export function useUpdatePreferences() {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const queryKey = KEY(workspaceId ?? '')

  return useMutation({
    meta: { silentError: true },
    onMutate: async (patch: Partial<MemberPreferences>) => {
      if (!workspaceId) return { previous: undefined }
      await qc.cancelQueries({ queryKey })
      const previous = qc.getQueryData<MemberContext>(queryKey)
      if (previous) {
        qc.setQueryData<MemberContext>(queryKey, {
          ...previous,
          preferences: { ...previous.preferences, ...patch },
        })
      }
      return { previous }
    },

    mutationFn: async (patch: Partial<MemberPreferences>) => {
      if (!workspaceId) throw new Error('No active workspace')
      const snapshot = qc.getQueryData<MemberContext>(queryKey)
      const merged = snapshot?.preferences
      if (!merged) throw new Error('No preferences snapshot')

      if ('personalDefault' in patch) {
        await memberContextApi.putPersonalDefault(patch.personalDefault ? toBackend(merged) : null)
      }
      const hasMemberPatch = Object.keys(patch).some((k) => k !== 'personalDefault')
      if (hasMemberPatch) {
        await memberContextApi.putMemberPrefs(workspaceId, toBackend(merged))
      }
      return merged
    },

    onError: (_err, _patch, ctx) => {
      if (ctx?.previous) qc.setQueryData<MemberContext>(queryKey, ctx.previous)
      toast.error('Could not save preferences', {
        description: 'Your last change was rolled back. Check your connection and try again.',
      })
    },

    onSuccess: () => {
      qc.invalidateQueries({ queryKey })
      publishMemberContextChange(workspaceId)
    },
  })
}

// D45 — list of workspaces the current human principal belongs to. This is the
// access-control source of truth for every workspace-scoped route (see
// WorkspaceLayout's gate), so it must reflect the server, never a snapshot: a
// workspace created seconds ago in the console has to be reachable on the next
// load. `staleTime: 0` makes every mount revalidate; the key is also excluded
// from App.tsx's PERSIST_KEYS so it's never rehydrated stale from IndexedDB.
// All workspace-list consumers go through this hook — the freshness policy
// lives in exactly one place.
export function useMyWorkspaces() {
  return useQuery({
    queryKey: ['my-workspaces'],
    queryFn: () => memberContextApi.listMyWorkspaces(),
    staleTime: 0,
  })
}
