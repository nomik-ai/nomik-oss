// 🔴 PRESENTATION LAYER - Team Routes
//
// FIX-2 P0-2: every middleware is mounted PER-ROUTE rather than at the
// sub-router root. Express runs `router.use(...)` middleware on any request
// that reaches the sub-router — including requests destined for sibling
// routers mounted at the same prefix (this service mounts every router at
// /v1). The previous `router.use(authMiddleware)` here leaked the auth gate
// onto unrelated paths (capabilities, squads, the unauthenticated NATS
// resolver). Per-route mounting matches the pattern in workspaceRoutes and
// keeps each handler's middleware chain explicit + local.

import { Router, type RequestHandler } from 'express';
import { Database, principalContext, requireUuidParam } from '@nomik/platform';
import { TeamController } from '@presentation/controllers/TeamController';

export function createTeamRoutes(
  teamController: TeamController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();

  // Teams are per-user (no workspace scoping); principalContext(db) resolves
  // req.principal from the human's JWT globally so the controller reads
  // req.principal.userId / .id without touching req.user directly.
  // See IDENTITY-UNIFICATION.md §1.1.
  const asPrincipal = principalContext(db);

  router.post('/teams', authMiddleware, asPrincipal, teamController.createTeam);
  router.get('/teams', authMiddleware, asPrincipal, teamController.getUserTeams);
  router.get('/teams/:id', authMiddleware, asPrincipal, requireUuidParam('id'), teamController.getTeamById);
  router.put('/teams/:id', authMiddleware, asPrincipal, requireUuidParam('id'), teamController.updateTeam);
  router.delete('/teams/:id', authMiddleware, asPrincipal, requireUuidParam('id'), teamController.deleteTeam);

  // P1-16 — the invited user accepts an invite addressed to their email (flips invited → active).
  router.post('/teams/:id/accept', authMiddleware, asPrincipal, requireUuidParam('id'), teamController.acceptInvite);

  router.post('/teams/:id/members', authMiddleware, asPrincipal, requireUuidParam('id'), teamController.addMember);
  router.put('/teams/:id/members/:memberId', authMiddleware, asPrincipal, requireUuidParam('id'), requireUuidParam('memberId'), teamController.updateMemberRole);
  router.delete('/teams/:id/members/:memberId', authMiddleware, asPrincipal, requireUuidParam('id'), requireUuidParam('memberId'), teamController.removeMember);

  return router;
}
