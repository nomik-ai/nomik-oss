// 🟦 PRESENTATION LAYER — killswitch client (WS-ISO G23 kill-switch).
//
// Backend: services/workspaces-api/src/presentation/controllers/KillswitchController.ts
//   GET    /v1/workspaces/:id/kill-switch          (member+)
//   POST   /v1/workspaces/:id/kill-switch          (owner+)   { reason? }
//   DELETE /v1/workspaces/:id/kill-switch          (owner+)
//
// Per PRODUCT-TRUST-AND-GOVERNANCE §kill-switch: trips the workspace's
// `requireWorkspaceActive` gate — every agent-initiating + session-create
// route returns 503 until lifted. The workspace stays accessible (members
// can read; killswitch can be lifted) but no new agent work runs.

import { workspaceApiClient } from '@/shared/api/client'

export interface KillswitchState {
  active: boolean
  reason?: string | null
  triggeredAt?: string | null
  triggeredBy?: string | null
}

const headers = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

export const killswitchApi = {
  get: async (workspaceId: string): Promise<KillswitchState> => {
    const res = await workspaceApiClient.get(
      `/v1/workspaces/${workspaceId}/kill-switch`,
      { headers: headers(workspaceId) },
    )
    // Controller returns { killswitch: { paused, pausedAt, byPrincipalId, reason } | null }
    // (KillswitchController.get → ApiResponse.success({ killswitch: rec })). The trip flag lives at
    // `.killswitch.paused` — reading a top-level `active`/`killswitch_at` (neither exists) left the
    // operator PERMANENTLY BLIND: the ACTIVE card + "Lift" button never rendered, so a trip could be
    // neither seen nor cleared from the UI. DEEP-AUDIT-2026-06-15 §re-verify (FULLSTACK P0-4).
    const body = res.data?.data ?? res.data
    const ks = body?.killswitch ?? body
    return {
      active: Boolean(ks?.paused ?? ks?.pausedAt ?? ks?.killswitch_at),
      reason: ks?.reason ?? ks?.killswitch_reason ?? null,
      triggeredAt: ks?.pausedAt ?? ks?.killswitch_at ?? null,
      triggeredBy: ks?.byPrincipalId ?? ks?.triggeredBy ?? null,
    }
  },

  set: async (workspaceId: string, reason: string): Promise<void> => {
    await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/kill-switch`,
      { reason },
      { headers: headers(workspaceId) },
    )
  },

  clear: async (workspaceId: string): Promise<void> => {
    await workspaceApiClient.delete(
      `/v1/workspaces/${workspaceId}/kill-switch`,
      { headers: headers(workspaceId) },
    )
  },
}
