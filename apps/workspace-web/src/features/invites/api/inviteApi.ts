// 🔵 API LAYER - NEXT-3 Surface 4: invite-by-email-token frontend client.
//
// Pairs with workspaces-api `/v1/invites/:token[/accept]` (migration 100 +
// InviteController). The accept page is PUBLIC — no JWT required to look up
// an invite; the accept POST requires Bearer auth (caller proves their email
// via JWT, which the backend matches against the invite's email).

import { workspaceApiClient } from '@/shared/api/client'

export type InviteRole = 'owner' | 'admin' | 'member'

export interface InviteLookup {
  workspaceId: string
  workspaceName: string
  email: string
  role: InviteRole
  expiresAt: string
  acceptedAt: string | null
  expired: boolean
  accepted: boolean
}

export interface InviteAcceptResult {
  workspaceId: string
  workspaceName: string
  role: InviteRole
}

export const inviteApi = {
  /** Public — no auth. Returns the invite details so the accept page can
   *  render workspace name + role + pre-fill the signup form. */
  lookup: async (token: string): Promise<InviteLookup> => {
    const response = await workspaceApiClient.get(`/v1/invites/${encodeURIComponent(token)}`)
    return response.data.data
  },

  /** Authenticated — caller's JWT email must match the invite. The Bearer
   *  header is auto-injected by the workspaceApiClient request interceptor
   *  from `useAuthStore.getState().token` (see
   *  `apps/console-web/src/shared/api/client.ts`). Caller must therefore have
   *  a populated auth store (post-login or post-register) before invoking. */
  accept: async (token: string): Promise<InviteAcceptResult> => {
    const response = await workspaceApiClient.post(
      `/v1/invites/${encodeURIComponent(token)}/accept`
    )
    return response.data.data
  },
}
