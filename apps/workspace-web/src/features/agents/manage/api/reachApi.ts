// next-UX P4 (frame 14) — client for the agent reach matrix (workspaces-api, connectors module).
// Same wire shape as the other workspaces-api reads: auth rides the httpOnly cookie (withAuth),
// X-Workspace-Id scopes, the platform envelope is unwrapped. Read-only.

import { withAuth } from '@/shared/api/auth-headers'
import { runtimeConfig } from '@/lib/runtimeConfig'

export type ReachScope = 'workspace-shared' | 'personal-only'

export interface ReachRow {
  kind: string
  reachable: boolean
  scope: ReachScope
  bindingCount: number
}

export interface ReachMatrix {
  rows: ReachRow[]
  gate: { moneyAlwaysApproval: boolean; destructiveAlwaysApproval: boolean }
  autonomousPersonalUnreachable: boolean
}

const BASE = runtimeConfig.workspacesApiUrl

export const reachApi = {
  get: async (workspaceId: string, agentId: string): Promise<ReachMatrix> => {
    const res = await fetch(
      `${BASE}/v1/workspaces/${encodeURIComponent(workspaceId)}/agents/${encodeURIComponent(agentId)}/reach`,
      { headers: withAuth({ 'X-Workspace-Id': workspaceId }) },
    )
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.success) {
      throw new Error(body?.detail || body?.error?.message || `HTTP ${res.status}`)
    }
    return body.data.reach as ReachMatrix
  },
}
