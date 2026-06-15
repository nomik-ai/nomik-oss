import { workspaceApiClient } from '@/shared/api/client'
import { DEFAULT_AUTONOMY, type AutonomyPosture } from '../types'

// Real backend client (D4 + D14). Replaces the localStorage stub — now backed by
// /v1/workspaces/:id/autonomy on workspaces-api (PostgresAutonomyRepository,
// FORCEd RLS on workspace_id, owner-only on PUT).
//
// Server response shape:
//   { autonomy: { workspaceId, posture: AutonomyPosture, updatedByPrincipalId, updatedAt } }
// Missing row ⇒ server returns DEFAULT_AUTONOMY (auto-unless-money per D4/D16); we
// still merge defensively client-side so an unknown future class falls back too.

interface AutonomyResponse {
  autonomy: {
    workspaceId: string
    posture: AutonomyPosture
    updatedByPrincipalId: string | null
    updatedAt: string
  }
}

export const autonomyClient = {
  async get(workspaceId: string): Promise<AutonomyPosture> {
    const res = await workspaceApiClient.get<{ data: AutonomyResponse }>(
      `/v1/workspaces/${workspaceId}/autonomy`,
    )
    const posture = res.data?.data?.autonomy?.posture
    return { ...DEFAULT_AUTONOMY, ...(posture ?? {}) }
  },
  async save(workspaceId: string, posture: AutonomyPosture): Promise<AutonomyPosture> {
    const res = await workspaceApiClient.put<{ data: AutonomyResponse }>(
      `/v1/workspaces/${workspaceId}/autonomy`,
      { posture },
    )
    const saved = res.data?.data?.autonomy?.posture
    return { ...DEFAULT_AUTONOMY, ...(saved ?? posture) }
  },
}
