// 🔴 PRESENTATION LAYER - /v1/organizations/* — the organization tier (next-UX P5). Membership-scoped
// by construction (the controller resolves the caller's principal + joins through
// organization_member). Mount target: /v1/organizations in server.ts.

import { Router, type RequestHandler } from 'express';
import { rateLimit } from '@nomik/platform';
import { OrganizationController } from '@presentation/controllers/OrganizationController';

// Org writes keyed by JWT userId (accounts-api routes don't run principalContext, so 'user' resolves
// to req.tokenData.userId — same convention as meRoutes).
const limitWriteByUser: RequestHandler = rateLimit({ by: 'user', max: 20, windowMs: 60_000 });
// The public invite lookup is unauthenticated — rate-limit by IP to blunt token enumeration.
const limitLookupByIp: RequestHandler = rateLimit({ by: 'ip', max: 60, windowMs: 60_000 });

export const createOrganizationRoutes = (
  organizationController: OrganizationController,
  authMiddleware: RequestHandler,
): Router => {
  const router = Router();

  // Pending-token invite accept flow. Registered FIRST: `/invites/:token` is a fixed 2nd-segment path so
  // it never shadows `GET /:orgId` (1 segment). Lookup is PUBLIC (the token is the capability); accept
  // needs the invitee's JWT (their email must match the invite).
  router.get('/invites/:token', limitLookupByIp, organizationController.lookupInvite);
  router.post('/invites/:token/accept', authMiddleware, limitWriteByUser, organizationController.acceptInvite);

  router.post('/', authMiddleware, limitWriteByUser, organizationController.createOrg);
  router.get('/', authMiddleware, organizationController.listMyOrgs);
  router.get('/:orgId', authMiddleware, organizationController.getOrg);
  // Rename the org (owner/admin-gated).
  router.patch('/:orgId', authMiddleware, limitWriteByUser, organizationController.renameOrg);
  // The lazy-org tipping-point — turn a solo-org into a real, managed org (owner-only; lazy→active + rename).
  router.post('/:orgId/promote', authMiddleware, limitWriteByUser, organizationController.promoteOrg);
  // Delete the org (owner-only; ungroups workspaces + cascades members).
  router.delete('/:orgId', authMiddleware, limitWriteByUser, organizationController.deleteOrg);
  router.get('/:orgId/members', authMiddleware, organizationController.listMembers);
  // Change a member's role (owner/admin-gated; refuses demoting the last owner — 409).
  router.patch('/:orgId/members/:principalId', authMiddleware, limitWriteByUser, organizationController.setMemberRole);
  // Remove a member (owner/admin-gated; refuses the last owner — 409).
  router.delete('/:orgId/members/:principalId', authMiddleware, limitWriteByUser, organizationController.removeMember);
  // org-home cost roll-up (frame 02) — per-workspace spend across the org. Member-gated.
  router.get('/:orgId/cost', authMiddleware, organizationController.getCost);
  // org-home fleet roll-up (frame 02) — per-workspace agent counts across the org. Member-gated.
  router.get('/:orgId/fleet', authMiddleware, organizationController.getFleet);
  router.post('/:orgId/members', authMiddleware, limitWriteByUser, organizationController.addMember);
  // Invite an existing user to the org by email (the UI member-growth path; owner/admin-gated).
  router.post('/:orgId/invites', authMiddleware, limitWriteByUser, organizationController.inviteMember);
  // The tipping-point (frame 02) — attach an existing workspace to the org. Owner/admin + workspace-owner gated.
  router.post('/:orgId/workspaces', authMiddleware, limitWriteByUser, organizationController.attachWorkspace);
  // Detach a workspace from the org (inverse of attach). Owner/admin + workspace-owner gated.
  router.delete('/:orgId/workspaces/:workspaceId', authMiddleware, limitWriteByUser, organizationController.detachWorkspace);

  return router;
};
