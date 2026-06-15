// Real wire client for the D45 endpoints + WS7 §2.6 self-context surfaces.
// Endpoints:
//   GET /v1/me/context-default                                     → accounts-api
//   PUT /v1/me/context-default                                     → accounts-api
//   GET /v1/workspaces                                             → workspaces-api (list mine)
//   GET /v1/workspaces/:id/members                                 → workspaces-api (used to find self → role)
//   GET /v1/workspaces/:id/members/me/context-prefs                → workspaces-api
//   PUT /v1/workspaces/:id/members/me/context-prefs                → workspaces-api
//   GET /v1/workspaces/:id/members/me/context                      → workspaces-api (model-of-you, prefs, versions)

import type { ContextPrefs } from '@nomik/platform'
import { apiGet, apiPost, apiPut } from './client'

// The /v1/workspaces payload carries more (type, status, settings, …) — these
// are the fields the workspace chooser + switcher actually render.
export interface WorkspaceSummary {
  id: string
  name: string
  description?: string | null
  lastAccessedAt?: string | null
  // next-UX P1 (spaces) — the spatial level. The workspaces-api always returns it (migration-199
  // column is NOT NULL DEFAULT 'team'); the switcher groups by it and the layout shows the
  // private-space banner when it's 'personal'. Passthrough — listMyWorkspaces casts the row verbatim.
  kind: 'team' | 'personal' | 'org'
  // next-UX P5 org tier — the rollup-parent org (metadata, null when not in an org). Feeds the
  // breadcrumb's Org segment; the name is resolved from the cached org roster (useMyOrgs).
  orgId?: string | null
}

// Matches the workspaces-api members payload verbatim (camelCase). A prior version declared these
// snake_case, so every field read `undefined` at runtime — the self-lookup in useMemberContext was
// silently falling back, and humans never surfaced in the DM panel.
export interface MemberRow {
  id: string
  workspaceId: string
  principalId: string
  userId: string | null
  type: 'human' | 'agent'
  email: string | null
  displayName: string | null
  role: 'owner' | 'admin' | 'member'
  createdAt: string
}

export interface MemberContextModelRow {
  id: string
  workspace_id: string
  principal_id: string
  version: number
  model: Record<string, unknown>
  reason: string
  author: string
  created_at: string
}

export interface MyMemberContextResponse {
  principal_id: string
  is_own: true
  context_prefs: ContextPrefs
  current_model: MemberContextModelRow | null
  recent_versions: MemberContextModelRow[]
  /** gaps/12 A1 — null until the member dismisses the starter-context card (once-only guard). */
  onboarded_at: string | null
}

export const memberContextApi = {
  listMyWorkspaces: async (): Promise<WorkspaceSummary[]> => {
    const data = await apiGet<{ workspaces: WorkspaceSummary[] }>('/v1/workspaces')
    return data.workspaces ?? []
  },

  getPersonalDefault: async (): Promise<ContextPrefs | null> => {
    const data = await apiGet<{ context_default: ContextPrefs | null }>('/v1/me/context-default')
    return data.context_default
  },

  putPersonalDefault: async (value: ContextPrefs | null): Promise<ContextPrefs | null> => {
    const data = await apiPut<{ context_default: ContextPrefs | null }>('/v1/me/context-default', { context_default: value })
    return data.context_default
  },

  getMemberPrefs: async (workspaceId: string): Promise<ContextPrefs> => {
    const data = await apiGet<{ context_prefs: ContextPrefs }>(`/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/context-prefs`)
    return data.context_prefs
  },

  putMemberPrefs: async (workspaceId: string, value: ContextPrefs): Promise<ContextPrefs> => {
    const data = await apiPut<{ context_prefs: ContextPrefs }>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/context-prefs`,
      { context_prefs: value },
    )
    return data.context_prefs
  },

  // WS7 §2.6 — assembled member-context view. Returns prefs (D45) +
  // current_model (the durable "model of you" Nomik writes via inference;
  // null when no Nomik has authored a version yet — typical until the
  // OracleSeeder loop ships). recent_versions feeds the glass-box history.
  getMyContext: async (workspaceId: string): Promise<MyMemberContextResponse> => {
    return apiGet<MyMemberContextResponse>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/context`,
    )
  },

  // gaps/12 A1 — stamp myself oriented (the starter card's dismiss). Idempotent server-side.
  markOnboarded: async (workspaceId: string): Promise<string> => {
    const data = await apiPost<{ onboarded_at: string }>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members/me/onboarded`,
    )
    return data.onboarded_at
  },

  // List members of a workspace — used to find self → role. The list endpoint
  // returns ALL members; the caller filters by principal_id. (There's no
  // dedicated /members/me yet; if needed we'd add one to skip the full read.)
  listMembers: async (workspaceId: string): Promise<MemberRow[]> => {
    const data = await apiGet<{ members: MemberRow[] }>(
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/members`,
    )
    return data.members ?? []
  },
}
