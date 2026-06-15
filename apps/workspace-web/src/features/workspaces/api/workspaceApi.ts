import { workspaceApiClient } from '@/shared/api/client'
import type { WorkspaceListResponse, CreateWorkspaceData, CreateWorkspaceResponse, Workspace } from '@/shared/types/workspace'
import { levelOf } from '../lib/workspaceGroups'

// workspaces-api mounts routes at /v1/workspaces and wraps payloads as
// { success, data: {...}, metadata: { pagination } }.
export const workspaceApi = {
  getWorkspaces: async (params?: {
    page?: number
    limit?: number
    type?: string
    search?: string
  }): Promise<WorkspaceListResponse> => {
    const queryParams = new URLSearchParams()
    if (params?.page) queryParams.append('page', params.page.toString())
    if (params?.limit) queryParams.append('limit', params.limit.toString())
    if (params?.type) queryParams.append('type', params.type)
    if (params?.search) queryParams.append('search', params.search)

    const response = await workspaceApiClient.get(`/v1/workspaces?${queryParams.toString()}`)
    const body = response.data
    return {
      workspaces: body.data.workspaces,
      pagination: body.metadata?.pagination ?? {
        total: body.data.workspaces?.length ?? 0,
        page: params?.page ?? 1,
        limit: params?.limit ?? 20,
        totalPages: 1,
      },
    }
  },

  createWorkspace: async (data: CreateWorkspaceData): Promise<CreateWorkspaceResponse> => {
    const response = await workspaceApiClient.post('/v1/workspaces', data)
    return response.data.data
  },

  // next-UX P1 (spaces) — idempotent ENSURE of the caller's 🔒 personal space. Returns the
  // existing space (200) or creates it (201); either way the body carries the workspace. Safe to
  // call on every first-login (the migration-200 partial-unique index is the server-side backstop).
  ensurePersonal: async (): Promise<Workspace> => {
    const response = await workspaceApiClient.post('/v1/workspaces/personal')
    return response.data.data.workspace
  },

  getWorkspaceById: async (workspaceId: string): Promise<Workspace> => {
    const response = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}`)
    return response.data.data.workspace
  },

  updateWorkspace: async (workspaceId: string, data: Partial<CreateWorkspaceData>): Promise<Workspace> => {
    const response = await workspaceApiClient.put(`/v1/workspaces/${workspaceId}`, data)
    return response.data.data.workspace
  },

  // D49 — workspace deletion is TWO distinct primitives:
  //
  //   archiveWorkspace  → DELETE /v1/workspaces/:id    (soft-archive, REVERSIBLE)
  //   eraseWorkspace    → POST   /v1/workspaces/:id/erase  (GDPR, DESTRUCTIVE)
  //
  // Per D49 + PRODUCT-TRUST-AND-GOVERNANCE §sovereignty: the default user-facing
  // delete is reversible (sets is_archived=true; recoverable for accidental
  // deletes); GDPR right-to-erasure is the explicit destructive primitive (D16
  // human-only floor — typed-confirm required, drops all 3 planes: PG rows +
  // NATS account/streams/KV + per-workspace files).
  archiveWorkspace: async (workspaceId: string): Promise<void> => {
    await workspaceApiClient.delete(
      `/v1/workspaces/${workspaceId}`,
      { headers: { 'X-Workspace-Id': workspaceId } },
    )
  },

  eraseWorkspace: async (workspaceId: string): Promise<void> => {
    await workspaceApiClient.post(
      `/v1/workspaces/${workspaceId}/erase`,
      undefined,
      { headers: { 'X-Workspace-Id': workspaceId } },
    )
  },

  hasWorkspaces: async (): Promise<{ hasWorkspaces: boolean; count: number }> => {
    // next-UX P1 (spaces): a member's auto-provisioned PERSONAL space must NOT read as "already
    // has a workspace" — otherwise the onboarding wizard bounces a solo user straight out of
    // team-create. Count only non-personal (team/org) spaces. limit:100 is ample for the boolean
    // gate (any one team-like space in the first page ⇒ true); a user with >100 is long past onboarding.
    const response = await workspaceApi.getWorkspaces({ page: 1, limit: 100 })
    const teamLike = response.workspaces.filter((w) => levelOf(w.kind) !== 'personal')
    return {
      hasWorkspaces: teamLike.length > 0,
      count: teamLike.length,
    }
  },

  getMostRecentWorkspace: async (): Promise<Workspace | null> => {
    const response = await workspaceApi.getWorkspaces({ page: 1, limit: 1 })
    return response.workspaces[0] || null
  }
}
