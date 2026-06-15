// 🟢 DOMAIN LAYER — the organization entity (next-UX P5). An org groups workspaces under one rollup
// parent. `org_id` is metadata only — never a tenancy / RLS / NATS scope. Membership is the access
// scope (you see/manage an org only if you're a member).

export type OrgRole = 'owner' | 'admin' | 'member';

export const ORG_ROLES: readonly OrgRole[] = ['owner', 'admin', 'member'];

export interface Organization {
  readonly id: string;
  readonly name: string;
  readonly createdByPrincipalId: string | null;
  /** Lazy-org tipping-point (mig 017): null ⇒ an implicit SOLO-ORG (hidden from the org-home until
   *  promoted); set ⇒ an ACTIVE org (explicitly created, or promoted from a solo-org). */
  readonly promotedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The viewer's role in this org — populated ONLY by the detail read (getForUser), where the membership
   *  join already resolves it; undefined on list reads. Lets the detail endpoint skip a second role query. */
  readonly myRole?: OrgRole;
}

export interface OrganizationMember {
  readonly orgId: string;
  readonly principalId: string;
  readonly role: OrgRole;
  /** The member's display name (resolved via the identity.org_members SECDEF fn). null on the add
   *  response (which returns only the inserted row), populated by the members LIST. */
  readonly displayName: string | null;
  readonly createdAt: string;
}

// A pending-token invite as the PUBLIC accept page sees it (looked up by the unguessable token; never
// exposes the token row itself). `expired`/`accepted` are surfaced so the page can explain the state.
export interface OrgInviteLookup {
  readonly orgId: string;
  readonly orgName: string;
  readonly email: string;
  readonly role: OrgRole;
  readonly expiresAt: string;
  readonly expired: boolean;
  readonly accepted: boolean;
}

// One row of the org-home cost roll-up: a workspace in the org + its spend (cross-workspace; read via
// the workspace.org_cost_rollup SECURITY DEFINER fn, which bypasses the per-workspace RLS).
export interface OrgWorkspaceCost {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly costUsdCents: number;
  readonly tokensIn: number;
  readonly tokensOut: number;
}

// One row of the org-home FLEET roll-up: a workspace in the org + its agent counts (cross-workspace;
// read via the agent.org_fleet_rollup SECURITY DEFINER fn).
export interface OrgWorkspaceFleet {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly agentCount: number;
  readonly activeCount: number;
}
