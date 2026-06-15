// next-UX P5 (M4) — FE mirror of the org tier (accounts-api modules: org entity + membership +
// org-home cost roll-up). An org groups workspaces under one rollup parent; membership is the access
// scope. org_id is metadata only (never a tenancy boundary).

export type OrgRole = 'owner' | 'admin' | 'member'

export interface Organization {
  id: string
  name: string
  createdByPrincipalId: string | null
  /** Lazy-org tipping-point: null ⇒ an implicit solo-org (a "turn on" candidate, hidden from the
   *  org-home); set ⇒ an active org. */
  promotedAt: string | null
  createdAt: string
  updatedAt: string
  /** The viewer's role in this org (only populated by the detail GET) — gates owner/admin-only affordances. */
  myRole?: OrgRole
}

/** The org-home payload: active orgs + the lazy solo-orgs the caller could turn on. */
export interface MyOrgs {
  organizations: Organization[]
  promotable: Organization[]
}

export interface OrganizationMember {
  orgId: string
  principalId: string
  role: OrgRole
  displayName: string | null
  createdAt: string
}

// Inviting by email either adds an existing user, or mints a pending token for a not-yet-user.
export type InviteResult =
  | { status: 'added'; member: OrganizationMember }
  | { status: 'pending'; token: string; expiresAt: string }

// org-as-billing-parent: the org's plan + catalog (read from workspaces-api, where billing lives). The org
// plan is a FLOOR — every workspace in the org inherits it (MAX(workspace plan, org plan)).
export interface OrgPlan {
  id: string
  name: string
  amountCents: number
  stripePriceId: string | null
}
export interface OrgBilling {
  subscription: { planId: string; status: string } | null
  plan: OrgPlan
  plans: OrgPlan[]
  role: OrgRole
}

// A pending invite as the accept banner sees it (public lookup by token).
export interface OrgInviteLookup {
  orgName: string
  role: OrgRole
  email: string
  expiresAt: string
  expired: boolean
  accepted: boolean
}

// One row of the org-home cost roll-up: a workspace in the org + its spend (cents).
export interface OrgWorkspaceCost {
  workspaceId: string
  workspaceName: string
  costUsdCents: number
  tokensIn: number
  tokensOut: number
}

export interface OrgCostRollup {
  workspaces: OrgWorkspaceCost[]
  total: { costUsdCents: number; tokensIn: number; tokensOut: number }
}

export interface OrgWorkspaceFleet {
  workspaceId: string
  workspaceName: string
  agentCount: number
  activeCount: number
}

export interface OrgFleetRollup {
  workspaces: OrgWorkspaceFleet[]
  total: { agentCount: number; activeCount: number }
}
