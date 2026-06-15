import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { organizationsApi } from '../api/organizationsApi'
import type { OrgRole } from '../api/types'

// One fetch of the org-home payload, two views via `select`: the ACTIVE orgs (the home + the topbar
// org switcher) and the lazy "turn on" candidates. Same queryKey → react-query dedupes to a single
// request, and useMyOrgs keeps yielding Organization[] so existing consumers (WorkspaceSwitcher) are untouched.
export const useMyOrgs = () =>
  useQuery({ queryKey: ['orgs'] as const, queryFn: organizationsApi.listMine, select: (d) => d.organizations })

export const usePromotableOrgs = () =>
  useQuery({ queryKey: ['orgs'] as const, queryFn: organizationsApi.listMine, select: (d) => d.promotable })

export const useOrg = (id: string) =>
  useQuery({ queryKey: ['org', id] as const, queryFn: () => organizationsApi.get(id), enabled: !!id })

export const useOrgMembers = (id: string) =>
  useQuery({ queryKey: ['org-members', id] as const, queryFn: () => organizationsApi.members(id), enabled: !!id })

export const useOrgCost = (id: string) =>
  useQuery({ queryKey: ['org-cost', id] as const, queryFn: () => organizationsApi.cost(id), enabled: !!id })

export const useOrgFleet = (id: string) =>
  useQuery({ queryKey: ['org-fleet', id] as const, queryFn: () => organizationsApi.fleet(id), enabled: !!id })

export const useCreateOrg = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => organizationsApi.create(name),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['orgs'] }),
  })
}

// The tipping-point — turn a lazy solo-org on (optionally naming it). Refetch the org payload: it leaves
// `promotable` and enters `organizations`.
export const usePromoteOrg = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ orgId, name }: { orgId: string; name?: string }) => organizationsApi.promote(orgId, name),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['orgs'] }),
  })
}

// The tipping-point — attach a workspace to the org, then refetch the cost + fleet rollups so it shows up.
export const useAttachWorkspace = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (workspaceId: string) => organizationsApi.attachWorkspace(orgId, workspaceId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['org-cost', orgId] })
      qc.invalidateQueries({ queryKey: ['org-fleet', orgId] })
    },
  })
}

export const useRenameOrg = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (name: string) => organizationsApi.rename(orgId, name),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['org', orgId] })
      qc.invalidateQueries({ queryKey: ['orgs'] })
    },
  })
}

export const useRemoveMember = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (principalId: string) => organizationsApi.removeMember(orgId, principalId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['org-members', orgId] }),
  })
}

// Invite by email → if an existing user was added, refetch the roster (a pending invite adds no member yet).
export const useInviteMember = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ email, role }: { email: string; role: OrgRole }) => organizationsApi.inviteMember(orgId, email, role),
    onSuccess: (r) => { if (r.status === 'added') qc.invalidateQueries({ queryKey: ['org-members', orgId] }) },
  })
}

// The accept side (the invitee lands on /organizations?invite=<token>): public lookup, then accept.
export const useLookupInvite = (token: string) =>
  useQuery({ queryKey: ['org-invite', token] as const, queryFn: () => organizationsApi.lookupInvite(token), enabled: !!token, retry: false })

export const useAcceptInvite = () => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (token: string) => organizationsApi.acceptInvite(token),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['orgs'] }),
  })
}

export const useSetMemberRole = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ principalId, role }: { principalId: string; role: OrgRole }) =>
      organizationsApi.setMemberRole(orgId, principalId, role),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['org-members', orgId] }),
  })
}

// Detach a workspace from the org → refetch the cost + fleet rollups so it drops off.
export const useDetachWorkspace = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (workspaceId: string) => organizationsApi.detachWorkspace(orgId, workspaceId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['org-cost', orgId] })
      qc.invalidateQueries({ queryKey: ['org-fleet', orgId] })
    },
  })
}

// Delete the org → drop it from the orgs list (the caller navigates away).
export const useDeleteOrg = (orgId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => organizationsApi.remove(orgId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['orgs'] }),
  })
}
