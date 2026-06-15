// 🟢 DOMAIN LAYER — organization repository contract. accounts-api has no RLS; access is
// MEMBERSHIP-SCOPED — every read resolves the caller's human principal and joins through
// identity.organization_member, so a non-member sees nothing.

import type { Organization, OrganizationMember, OrgRole, OrgWorkspaceCost, OrgWorkspaceFleet, OrgInviteLookup } from '@domain/entities/Organization';

/** Outcome of accepting a pending invite. */
export type AcceptInviteResult =
  | { status: 'accepted'; orgId: string }
  | { status: 'not_found' | 'expired' | 'already_accepted' | 'email_mismatch' | 'no_principal' };

export interface OrganizationRepository {
  /** Create an org and make the creating user its OWNER (atomic). Resolves the user's human principal.
   *  An explicit create is ACTIVE from birth (promoted_at = now()). */
  create(name: string, creatorUserId: string): Promise<Organization>;
  /** ACTIVE orgs the user belongs to (membership-scoped, promoted_at IS NOT NULL), newest first. Lazy
   *  solo-orgs are excluded — they surface via listPromotableForUser. */
  listForUser(userId: string): Promise<Organization[]>;
  /** The user's LAZY solo-orgs they could turn on — owned (role 'owner') + not yet promoted. These are
   *  the org-home "turn on" candidates; each is named after its workspace. */
  listPromotableForUser(userId: string): Promise<Organization[]>;
  /** Promote a lazy solo-org to ACTIVE (the tipping-point): stamp promoted_at (idempotent — keeps the
   *  original if already set) + optionally rename. Owner-gated at the controller. Returns the now-active
   *  org, or null if it's gone. */
  promote(orgId: string, name: string | null): Promise<Organization | null>;
  /** The org IF the user is a member, else null. */
  getForUser(orgId: string, userId: string): Promise<Organization | null>;
  /** The user's role in the org, or null if not a member (gates member writes). */
  roleOfUser(orgId: string, userId: string): Promise<OrgRole | null>;
  /** Members of the org WITH display names (via the identity.org_members SECDEF fn, membership-gated
   *  on the caller — empty for a non-member; the controller also 404s a non-member first). */
  listMembers(orgId: string, callerUserId: string): Promise<OrganizationMember[]>;
  /** Rename the org (owner/admin-gated at the controller). Returns the updated org, or null if gone. */
  rename(orgId: string, name: string): Promise<Organization | null>;
  /** Add/upsert a principal's membership (owner/admin-gated at the controller). */
  addMember(orgId: string, principalId: string, role: OrgRole): Promise<OrganizationMember>;
  /** Invite an EXISTING user to the org by email: resolve email → user → human principal → addMember
   *  (owner/admin-gated at the controller). 'no_such_user' when the email maps to no account / no human
   *  principal yet (the lean invite covers existing users; pending-token invites are a follow-up). */
  addMemberByEmail(orgId: string, email: string, role: OrgRole): Promise<{ status: 'added'; member: OrganizationMember } | { status: 'no_such_user' }>;
  /** Mint a pending token-bearing invite for an email with no account yet (replaces any existing pending
   *  invite for the same org+email). Owner/admin-gated at the controller. */
  createInvite(orgId: string, email: string, role: OrgRole, invitedByUserId: string): Promise<{ token: string; expiresAt: string; orgName: string }>;
  /** Public lookup of a pending invite by its (unguessable) token — for the accept page. null if unknown. */
  lookupInvite(token: string): Promise<OrgInviteLookup | null>;
  /** Accept a pending invite: the caller's email must match the invite's; on success they join the org
   *  (upsert) and the invite is marked accepted. Atomic. See AcceptInviteResult for the outcomes. */
  acceptInvite(token: string, callerUserId: string): Promise<AcceptInviteResult>;
  /** Remove a principal's membership (owner/admin-gated at the controller). Refuses to remove the LAST
   *  owner (that would orphan the org). 'removed' | 'not_found' | 'last_owner'. */
  removeMember(orgId: string, principalId: string): Promise<'removed' | 'not_found' | 'last_owner'>;
  /** Change an existing member's role (owner/admin-gated at the controller). Refuses to demote the LAST
   *  owner out of 'owner' (would orphan the org). 'updated' | 'not_found' | 'last_owner'. */
  setMemberRole(orgId: string, principalId: string, role: OrgRole): Promise<'updated' | 'not_found' | 'last_owner'>;
  /** The org tipping-point: move an existing workspace under this org (via the
   *  workspace.attach_workspace_to_org SECDEF fn — double-gated INSIDE on workspace ownership + org
   *  owner/admin). Returns the new org_id on success, or null when the caller isn't authorized / no such
   *  workspace (the caller can't distinguish the two — no leak). */
  attachWorkspace(orgId: string, workspaceId: string, callerUserId: string): Promise<string | null>;
  /** Detach a workspace from the org (back to ungrouped). Double-gated INSIDE the SECDEF fn on workspace
   *  ownership + org owner/admin + the workspace being in THIS org. true = detached, false = not allowed. */
  detachWorkspace(orgId: string, workspaceId: string, callerUserId: string): Promise<boolean>;
  /** Delete the org (OWNER-only; ungroups its workspaces, cascades members). Via the SECDEF fn. true =
   *  deleted, false = caller is not an owner. */
  deleteOrg(orgId: string, callerUserId: string): Promise<boolean>;
  /** Org-home cost roll-up: per-workspace spend across the org (cross-workspace, via the
   *  workspace.org_cost_rollup SECDEF fn — membership-gated inside the fn; empty for a non-member). */
  costRollup(orgId: string, callerUserId: string): Promise<OrgWorkspaceCost[]>;
  /** Org-home fleet roll-up: per-workspace agent counts across the org (via the agent.org_fleet_rollup
   *  SECDEF fn — membership-gated; empty for a non-member). */
  fleetRollup(orgId: string, callerUserId: string): Promise<OrgWorkspaceFleet[]>;
}
