// next-UX P4 (gap 3.2) — client for the agent persona version history (workspaces-api,
// agentRuntimeRoutes). Same wire shape as the reach read: auth rides the httpOnly cookie (withAuth),
// X-Workspace-Id scopes, the platform envelope is unwrapped. Read-only. The server returns raw
// snake_case change-log rows; we map to camelCase here so the components stay FE-idiomatic.

import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '@/lib/runtimeConfig'

export type PersonaChangeOp = 'merge' | 'replace'

// A persona snapshot (before/after) is the loose persona JSONB; it embeds persona_version, so the
// timeline can show the version a change produced. Kept as an open record — the only field the UI
// reads structurally is persona_version.
export type PersonaSnapshot = Record<string, unknown> | null

export interface PersonaHistoryEntry {
  id: string
  actorKind: string // 'principal' (UI) | 'agent' (squad-MCP)
  actorId: string
  op: PersonaChangeOp
  patch: Record<string, unknown> | null // what was passed in (the change)
  before: PersonaSnapshot
  after: PersonaSnapshot
  reason: string | null
  createdAt: string
}

interface RawEntry {
  id: string
  actor_kind: string
  actor_id: string
  op: string
  patch: Record<string, unknown> | null
  before: PersonaSnapshot
  after: PersonaSnapshot
  reason: string | null
  created_at: string
}

const BASE = runtimeConfig.workspacesApiUrl

/** Read the persona_version embedded in a snapshot, if present. */
export function versionOf(snap: PersonaSnapshot): number | null {
  const v = Number((snap as { persona_version?: unknown } | null)?.persona_version)
  return Number.isFinite(v) ? v : null
}

export const personaHistoryApi = {
  get: async (workspaceId: string, agentId: string, limit?: number): Promise<PersonaHistoryEntry[]> => {
    const qs = limit ? `?limit=${encodeURIComponent(String(limit))}` : ''
    const res = await fetch(
      `${BASE}/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/persona/history${qs}`,
      { headers: withAuth({ 'X-Workspace-Id': workspaceId }) },
    )
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.success) {
      throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
    }
    const rows = (body.data?.entries ?? []) as RawEntry[]
    return rows.map((r) => ({
      id: r.id,
      actorKind: r.actor_kind,
      actorId: r.actor_id,
      op: r.op === 'replace' ? 'replace' : 'merge',
      patch: r.patch,
      before: r.before,
      after: r.after,
      reason: r.reason,
      createdAt: r.created_at,
    }))
  },
}
