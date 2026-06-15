// next-UX P4 (M3) — FE mirror of the external/BYO agent binding (services/workspaces-api
// modules/external-agents). The endpoint is SSRF-validated server-side at bind-time; there are no
// secrets on the row (the platform never sends its credentials to the external endpoint).

export type ExternalAgentStatus = 'pending' | 'active' | 'revoked'

export interface ExternalAgent {
  id: string
  label: string
  endpointUrl: string
  grantedTools: string[]
  status: ExternalAgentStatus
  createdByPrincipalId: string | null
  createdAt: string
  updatedAt: string
  revokedAt: string | null
}

export interface RegisterExternalAgentInput {
  label: string
  endpointUrl: string
  grantedTools?: string[]
}
