import { workspaceApiClient } from '@/shared/api/client'
import type { WorkspaceMember, WorkspaceRole, DirectoryMember } from '../types'

// WS-ISO workspace_members. Admin-gated server-side; D4 human-only floor
// surfaces as a 409 with title "Last Owner Floor"; missing user surfaces as 404.

// add() resolves to ONE of two shapes the backend returns:
//   - existing user → 201 { pending:false, ... }  → member joined immediately
//   - no account yet → 202 { pending:true, invitedEmail, role, expiresAt }
//     → a token invite was created + emailed; surfaced in the pending panel.
export type AddMemberResult =
  | { pending: false; role: WorkspaceRole }
  | { pending: true; invitedEmail: string; role: WorkspaceRole; expiresAt: string }

// A pending (unaccepted, unexpired) token invite for the workspace.
export interface PendingInvite {
  token: string
  email: string
  role: WorkspaceRole
  createdAt: string
  expiresAt: string
  acceptUrl: string
}

export const membersClient = {
  async list(workspaceId: string): Promise<WorkspaceMember[]> {
    const res = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}/members`)
    return res.data.data.members as WorkspaceMember[]
  },

  // next-UX P1 (spaces, frame 06) — the caller's CROSS-space people directory (not workspace-scoped).
  async directory(): Promise<DirectoryMember[]> {
    const res = await workspaceApiClient.get(`/v1/members`)
    return res.data.data.members as DirectoryMember[]
  },

  async add(workspaceId: string, email: string, role: WorkspaceRole): Promise<AddMemberResult> {
    const res = await workspaceApiClient.post(`/v1/workspaces/${workspaceId}/members`, { email, role })
    return res.data.data as AddMemberResult
  },

  async listInvites(workspaceId: string): Promise<PendingInvite[]> {
    const res = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}/invites`)
    return res.data.data.invites as PendingInvite[]
  },

  async revokeInvite(workspaceId: string, token: string): Promise<void> {
    await workspaceApiClient.delete(`/v1/workspaces/${workspaceId}/invites/${encodeURIComponent(token)}`)
  },

  async resendInvite(workspaceId: string, token: string): Promise<void> {
    await workspaceApiClient.post(`/v1/workspaces/${workspaceId}/invites/${encodeURIComponent(token)}/resend`)
  },

  async setRole(workspaceId: string, principalId: string, role: WorkspaceRole): Promise<void> {
    await workspaceApiClient.patch(`/v1/workspaces/${workspaceId}/members/${principalId}`, { role })
  },

  async remove(workspaceId: string, principalId: string): Promise<void> {
    await workspaceApiClient.delete(`/v1/workspaces/${workspaceId}/members/${principalId}`)
  },
}
