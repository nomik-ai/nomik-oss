// Review-tier data-access log — the GDPR trail of which agent read/exported what
// `data`-category resource (PII/CRM/doc), when, with what outcome. Mirrors the
// projection workspaces-api ConnectorsController.listReviewLog returns.

export interface Review {
  id: string
  at: string
  requesterId: string
  agentDisplayName?: string
  connectorKind: string | null
  actionName: string | null
  summary: string | null
  riskCategory: string
  status: 'executed' | 'failed'
  failureDetail?: string
}
