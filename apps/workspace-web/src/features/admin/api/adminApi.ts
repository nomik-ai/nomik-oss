// 🟦 PRESENTATION LAYER — admin / audit client.
//
// Backend: services/workspaces-api/src/modules/audit/auditRoutes.ts
//   GET /v1/workspaces/:id/audit               (owner+, scoped) — filterable list
//   GET /v1/workspaces/:id/audit/:auditId      (owner+, scoped) — single entry
//
// Per WS11 §audit-log: every consequential primitive (D4 gated set + GDPR
// export/erase + member role changes + killswitch trip/lift + vault write/delete)
// emits an audit entry. This client lists them with simple filters.

import { workspaceApiClient } from '@/shared/api/client'

export interface AuditEntry {
  id: string
  workspaceId: string
  principalId: string | null
  primitive: string
  outcome: 'success' | 'error' | 'denied'
  ctx?: Record<string, unknown>
  createdAt: string
}

export interface AuditFilters {
  primitive?: string
  principalId?: string
  outcome?: AuditEntry['outcome']
  since?: string  // ISO 8601
  until?: string  // ISO 8601
  limit?: number
}

// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the backend resolves every
// principal id on the page (row actor + the connector decision-ledger's acting/bound principals) →
// a name map, so the ledger renders "on behalf of Alice Martin" instead of a UUID. Empty when the
// projection (mig 184) isn't applied → the FE falls back to the raw id.
export interface PrincipalName { displayName: string | null; kind: string }
export type PrincipalNameMap = Record<string, PrincipalName>
export interface AuditListResult { entries: AuditEntry[]; principals: PrincipalNameMap }

const headers = (workspaceId: string) => ({ 'X-Workspace-Id': workspaceId })

export const adminApi = {
  listAudit: async (workspaceId: string, filters: AuditFilters = {}): Promise<AuditListResult> => {
    const params = new URLSearchParams()
    if (filters.primitive)   params.set('primitive',   filters.primitive)
    if (filters.principalId) params.set('principalId', filters.principalId)
    if (filters.outcome)     params.set('outcome',     filters.outcome)
    if (filters.since)       params.set('since',       filters.since)
    if (filters.until)       params.set('until',       filters.until)
    if (filters.limit)       params.set('limit',       String(filters.limit))
    const qs = params.toString()
    const res = await workspaceApiClient.get(
      `/v1/workspaces/${workspaceId}/audit${qs ? `?${qs}` : ''}`,
      { headers: headers(workspaceId) },
    )
    const body = res.data?.data ?? res.data
    const entries: AuditEntry[] = Array.isArray(body?.entries) ? body.entries : (Array.isArray(body) ? body : [])
    const principals: PrincipalNameMap = (body?.principals && typeof body.principals === 'object') ? body.principals : {}
    return { entries, principals }
  },
}
