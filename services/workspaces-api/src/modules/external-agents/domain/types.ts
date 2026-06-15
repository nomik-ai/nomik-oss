// 🟢 DOMAIN LAYER — next-UX P4 (M3): external / BYO agents (IMPLEMENTATION-PLAN §102). An external
// agent is a user-supplied HTTP endpoint the platform may dispatch work to, with a reach allow-list.
// The endpoint is SSRF-validated at bind-time (presentation) before any row is written.

export type ExternalAgentStatus = 'pending' | 'active' | 'revoked';

export const EXTERNAL_AGENT_STATUSES: readonly ExternalAgentStatus[] = ['pending', 'active', 'revoked'];

export interface ExternalAgent {
  readonly id: string;
  readonly workspaceId: string;
  readonly label: string;
  readonly endpointUrl: string;
  /** The reach allow-list — tool/connector keys the external agent may invoke. ENFORCED at the
   *  connector gate on dispatch (a later slice); stored here. Empty = no reach. */
  readonly grantedTools: string[];
  readonly status: ExternalAgentStatus;
  readonly createdByPrincipalId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
}

export interface RegisterExternalAgentInput {
  readonly label: string;
  /** Already SSRF-validated by the controller (assertSafeRemoteUrl) before reaching the repo. */
  readonly endpointUrl: string;
  readonly grantedTools: string[];
  // Context-stamped from req.principal at the controller — NEVER client-set (§178).
  readonly createdByPrincipalId: string | null;
}
