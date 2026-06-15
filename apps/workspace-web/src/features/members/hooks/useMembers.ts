import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { membersClient } from '../api/membersClient'
import type { WorkspaceMember, WorkspaceRole } from '../types'

const key = (workspaceId: string) => ['workspace-members', workspaceId] as const
const invitesKey = (workspaceId: string) => ['workspace-invites', workspaceId] as const

type Snapshot = { prev: WorkspaceMember[] | undefined }

export const useMembersQuery = (workspaceId: string) =>
  useQuery({
    queryKey: key(workspaceId),
    queryFn: () => membersClient.list(workspaceId),
    enabled: !!workspaceId,
  })

// next-UX P1 (spaces, frame 06) — the caller's CROSS-space people directory (not workspace-scoped).
export const useMemberDirectory = () =>
  useQuery({
    queryKey: ['member-directory'] as const,
    queryFn: () => membersClient.directory(),
  })

export const useAddMember = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (vars: { email: string; role: WorkspaceRole }) =>
      membersClient.add(workspaceId, vars.email, vars.role),
    // Refresh BOTH lists: an existing user joins the member roster; a new
    // email becomes a pending invite. We don't know which until the response,
    // so invalidate both.
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key(workspaceId) })
      qc.invalidateQueries({ queryKey: invitesKey(workspaceId) })
    },
  })
}

// Pending token-invites for the workspace (people who don't have an account
// yet). Drives the MembersPage "Pending invitations" panel.
export const useWorkspaceInvites = (workspaceId: string, enabled: boolean) =>
  useQuery({
    queryKey: invitesKey(workspaceId),
    queryFn: () => membersClient.listInvites(workspaceId),
    enabled: !!workspaceId && enabled,
  })

export const useRevokeInvite = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (token: string) => membersClient.revokeInvite(workspaceId, token),
    onSuccess: () => qc.invalidateQueries({ queryKey: invitesKey(workspaceId) }),
  })
}

export const useResendInvite = (workspaceId: string) => {
  return useMutation({
    mutationFn: (token: string) => membersClient.resendInvite(workspaceId, token),
  })
}

export const useSetMemberRole = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation<void, Error, { principalId: string; role: WorkspaceRole }, Snapshot>({
    mutationFn: (vars) => membersClient.setRole(workspaceId, vars.principalId, vars.role),
    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: key(workspaceId) })
      const prev = qc.getQueryData<WorkspaceMember[]>(key(workspaceId))
      if (prev) {
        qc.setQueryData<WorkspaceMember[]>(
          key(workspaceId),
          prev.map((m) => (m.principalId === vars.principalId ? { ...m, role: vars.role } : m)),
        )
      }
      return { prev }
    },
    onError: (_e, _vars, ctx) => {
      if (ctx?.prev) qc.setQueryData(key(workspaceId), ctx.prev)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key(workspaceId) }),
  })
}

export const useRemoveMember = (workspaceId: string) => {
  const qc = useQueryClient()
  return useMutation<void, Error, string, Snapshot>({
    mutationFn: (principalId) => membersClient.remove(workspaceId, principalId),
    onMutate: async (principalId) => {
      await qc.cancelQueries({ queryKey: key(workspaceId) })
      const prev = qc.getQueryData<WorkspaceMember[]>(key(workspaceId))
      if (prev) {
        qc.setQueryData<WorkspaceMember[]>(
          key(workspaceId),
          prev.filter((m) => m.principalId !== principalId),
        )
      }
      return { prev }
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(key(workspaceId), ctx.prev)
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key(workspaceId) }),
  })
}
