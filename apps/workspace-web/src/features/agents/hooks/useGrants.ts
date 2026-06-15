// APPROVAL-FLOW-REDESIGN v0.4 — standing-grants data layer.
//
// Workspaces-api exposes:
//   - GET  /v1/workspaces/:ws/grants           — list active grants
//   - POST /v1/workspaces/:ws/grants/:id/revoke — revoke a grant (operator only)
//
// Grants are CREATED implicitly on approve+execute (server-side, no client
// action). The operator's only verbs here are LIST + REVOKE — there's no
// "create grant" UX because grants come from approving the first request.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { withAuth } from '@/shared/api/auth-headers'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { noScopeBleed } from '@/shared/lib/scopeTransition'

export interface ActionGrant {
  id: string
  workspaceId: string
  requesterId: string
  connectorKind: string
  actionName: string
  verb: string
  grantedAt: string
  grantedBy: string
  approvalId?: string
  expiresAt?: string
  revokedAt?: string
  revokeReason?: string
  // Budget envelope — present only on a SIGNED mandate (source='signed'); a plain
  // standing grant (source='auto') has none. Lets the view split the two.
  source?: 'auto' | 'signed'
  amountCap?: number
  windowCap?: number
  windowKind?: 'day' | 'week' | 'month'
  consumed?: number
  currency?: string
  payeeMatch?: { mode: 'allowlist'; payees: string[] }
}

const KEY = (workspaceId: string) => ['action-grants', workspaceId] as const

async function fetchGrants(workspaceId: string): Promise<ActionGrant[]> {
  const res = await fetch(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/grants`,
    { headers: withAuth() },
  )
  const body = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: { grants?: ActionGrant[] }; detail?: string; error?: { message?: string } }
    | null
  if (!res.ok || !body?.success) {
    throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
  }
  return body.data?.grants ?? []
}

/** Active standing grants in the active workspace. Polls so a grant created
 *  by another tab's approve, or expired/revoked elsewhere, surfaces here too. */
export function useGrants() {
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    enabled: !!workspaceId,
    queryKey: KEY(workspaceId ?? ''),
    queryFn: () => fetchGrants(workspaceId as string),
    refetchInterval: 30_000,
    // Standing grants are an authorization surface — don't show the prior
    // workspace's grants (with revoke buttons) for a frame during a switch.
    placeholderData: noScopeBleed,
  })
}

export interface RevokeGrantVars {
  id: string
  reason?: string
}

/** Count of active grants in the active workspace — feeds the SurfaceList
 *  badge. Kept in the hook file (not the component file) so SurfaceList can
 *  import it WITHOUT pulling the whole GrantsView chunk into the main shell
 *  bundle — that would defeat the AgentMessagingLayout's lazy-import of
 *  GrantsView itself. */
export function useActiveGrantCount(): number {
  const { data = [] } = useGrants()
  return data.length
}

/** Revoke a grant by id. Idempotent: a second call on the same id returns 404
 *  because the partial-unique active index drops it post-revoke. */
export function useRevokeGrant() {
  const workspaceId = useActiveWorkspaceId()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, reason }: RevokeGrantVars) => {
      if (!workspaceId) throw new Error('No active workspace')
      const res = await fetch(
        `/v1/workspaces/${encodeURIComponent(workspaceId)}/grants/${encodeURIComponent(id)}/revoke`,
        {
          method: 'POST',
          headers: { ...withAuth(), 'Content-Type': 'application/json' },
          body: JSON.stringify(reason ? { reason } : {}),
        },
      )
      const body = (await res.json().catch(() => null)) as
        | { success?: boolean; data?: { grant?: ActionGrant; changed?: boolean }; detail?: string; error?: { message?: string } }
        | null
      if (!res.ok || !body?.success) {
        throw new Error(body?.detail || body?.error?.message || `Revoke failed: HTTP ${res.status}`)
      }
      return body.data
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY(workspaceId ?? '') })
    },
  })
}
