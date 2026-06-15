// Wire client for the org tier (next-UX P5). The org routes live on accounts-api, so this uses
// authApiClient (its baseURL) — same envelope unwrap (`res.data.data`) as meApi. Membership is gated
// server-side: a non-member's get/members/cost is a 404 / empty.

import { authApiClient } from '@/shared/api/client'
import type { Organization, OrganizationMember, OrgCostRollup, OrgFleetRollup, OrgRole, MyOrgs, InviteResult, OrgInviteLookup } from './types'

const unwrap = (res: { data?: unknown }): any => (res.data as any)?.data ?? res.data

export const organizationsApi = {
  // Active orgs + the lazy solo-orgs the caller could turn on, in one round-trip (the hooks `select` the
  // slice they need, so the org-home fetches this once).
  listMine: async (): Promise<MyOrgs> => {
    const d = unwrap(await authApiClient.get('/v1/organizations'))
    return { organizations: d.organizations ?? [], promotable: d.promotable ?? [] }
  },

  get: async (id: string): Promise<Organization> => {
    const d = unwrap(await authApiClient.get(`/v1/organizations/${encodeURIComponent(id)}`))
    // The detail GET also returns the caller's role — fold it onto the org so the UI can gate affordances.
    return { ...d.organization, myRole: d.role ?? undefined }
  },

  members: async (id: string): Promise<OrganizationMember[]> =>
    unwrap(await authApiClient.get(`/v1/organizations/${encodeURIComponent(id)}/members`)).members,

  cost: async (id: string): Promise<OrgCostRollup> =>
    unwrap(await authApiClient.get(`/v1/organizations/${encodeURIComponent(id)}/cost`)).cost,

  fleet: async (id: string): Promise<OrgFleetRollup> =>
    unwrap(await authApiClient.get(`/v1/organizations/${encodeURIComponent(id)}/fleet`)).fleet,

  create: async (name: string): Promise<Organization> =>
    unwrap(await authApiClient.post('/v1/organizations', { name })).organization,

  // The tipping-point: attach an existing workspace to the org. The server double-gates on workspace
  // ownership + org owner/admin (403 otherwise); the caller refetches the rollups on success.
  attachWorkspace: async (orgId: string, workspaceId: string): Promise<void> => {
    await authApiClient.post(`/v1/organizations/${encodeURIComponent(orgId)}/workspaces`, { workspaceId })
  },

  // Rename the org (owner/admin only — 403/404 otherwise).
  rename: async (orgId: string, name: string): Promise<Organization> =>
    unwrap(await authApiClient.patch(`/v1/organizations/${encodeURIComponent(orgId)}`, { name })).organization,

  // The tipping-point: turn a lazy solo-org into a real, active org (owner-only). Optionally names it in
  // the same call. Returns the now-active org.
  promote: async (orgId: string, name?: string): Promise<Organization> =>
    unwrap(await authApiClient.post(`/v1/organizations/${encodeURIComponent(orgId)}/promote`, name ? { name } : {})).organization,

  // Change a member's role (owner/admin only; the server 409s on demoting the last owner).
  setMemberRole: async (orgId: string, principalId: string, role: OrgRole): Promise<void> => {
    await authApiClient.patch(`/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(principalId)}`, { role })
  },

  // Invite by email (owner/admin only): adds an existing user, or mints a pending token for a not-yet-user.
  inviteMember: async (orgId: string, email: string, role: OrgRole): Promise<InviteResult> => {
    const d = unwrap(await authApiClient.post(`/v1/organizations/${encodeURIComponent(orgId)}/invites`, { email, role }))
    return d.pending ? { status: 'pending', token: d.token, expiresAt: d.expiresAt } : { status: 'added', member: d.member }
  },

  // Public lookup of a pending invite by token (the accept banner). Authed in practice — the invitee lands
  // here already logged in — but the endpoint itself needs no auth.
  lookupInvite: async (token: string): Promise<OrgInviteLookup> =>
    unwrap(await authApiClient.get(`/v1/organizations/invites/${encodeURIComponent(token)}`)).invite,

  // Accept a pending invite (authenticated; the caller's email must match). Returns the joined org id.
  acceptInvite: async (token: string): Promise<{ orgId: string }> =>
    unwrap(await authApiClient.post(`/v1/organizations/invites/${encodeURIComponent(token)}/accept`, {})),

  // Remove a member (owner/admin only; the server 409s on the last owner).
  removeMember: async (orgId: string, principalId: string): Promise<void> => {
    await authApiClient.delete(`/v1/organizations/${encodeURIComponent(orgId)}/members/${encodeURIComponent(principalId)}`)
  },

  // Detach a workspace from the org (inverse of attach; owner/admin + workspace-owner gated).
  detachWorkspace: async (orgId: string, workspaceId: string): Promise<void> => {
    await authApiClient.delete(`/v1/organizations/${encodeURIComponent(orgId)}/workspaces/${encodeURIComponent(workspaceId)}`)
  },

  // Delete the org (owner-only; ungroups workspaces + cascades members).
  remove: async (orgId: string): Promise<void> => {
    await authApiClient.delete(`/v1/organizations/${encodeURIComponent(orgId)}`)
  },
}
