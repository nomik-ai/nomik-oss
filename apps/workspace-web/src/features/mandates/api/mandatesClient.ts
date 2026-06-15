import { workspaceApiClient } from '@/shared/api/client'
import type { Debit, Mandate, SignMandateRequest } from '../types'

// Real backend client for the Mandate Center → /v1/workspaces/:id/mandates on
// workspaces-api. listMandates self-scopes server-side (an operator sees all of
// the workspace's signed mandates, enriched with the agent display name); sign
// resolves agentId → principal + enforces the safety floor; revoke reuses the
// grant-revoke route (a mandate IS a grant row).
export const mandatesClient = {
  async list(workspaceId: string): Promise<Mandate[]> {
    const res = await workspaceApiClient.get<{ data: { mandates: Mandate[] } }>(
      `/v1/workspaces/${workspaceId}/mandates`,
    )
    return res.data?.data?.mandates ?? []
  },

  async sign(workspaceId: string, body: SignMandateRequest): Promise<Mandate> {
    const res = await workspaceApiClient.post<{ data: { mandate: Mandate } }>(
      `/v1/workspaces/${workspaceId}/mandates`,
      body,
    )
    return res.data.data.mandate
  },

  // A mandate IS a signed grant row → revoke reuses /grants/:id/revoke
  // (human-only; an agent must not revoke its own spend authority).
  async revoke(workspaceId: string, mandateId: string, reason?: string): Promise<void> {
    await workspaceApiClient.post(`/v1/workspaces/${workspaceId}/grants/${mandateId}/revoke`, { reason })
  },

  // Spend ledger — every payment this mandate made (newest first, reversed-flagged).
  async debits(workspaceId: string, mandateId: string): Promise<Debit[]> {
    const res = await workspaceApiClient.get<{ data: { debits: Debit[] } }>(
      `/v1/workspaces/${workspaceId}/mandates/${mandateId}/debits`,
    )
    return res.data?.data?.debits ?? []
  },
}
