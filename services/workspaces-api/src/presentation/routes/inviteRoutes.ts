// 🔴 PRESENTATION LAYER - NEXT-3 Surface 4: invite-by-email-token routes.
//
// Mounted under /v1 in server.ts. Two routes:
//
//   GET  /v1/invites/:token          — public; uses SECURITY DEFINER lookup
//   POST /v1/invites/:token/accept   — Bearer-auth + principalContext; caller's
//                                       email must match invite (controller-side
//                                       check, not RLS). NO workspaceContext —
//                                       the workspace isn't known until the
//                                       controller resolves the token.
//
// principalContext(db) on the accept route resolves req.principal globally
// (no workspace required) — the controller then reads req.principal.id
// directly instead of doing its own ensureHumanPrincipal round-trip. The
// controller still binds workspace GUC via db.runInWorkspace before any
// RLS-scoped query, since the workspace is invite-derived.
// See docs/specs/IDENTITY-UNIFICATION.md §1.1.

import { Router, type RequestHandler } from 'express';
import { Database, principalContext } from '@nomik/platform';
import { InviteController } from '@presentation/controllers/InviteController';

export function createInviteRoutes(
  inviteController: InviteController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();

  // Public — no auth. The page that lands here is rendered for an
  // unauthenticated invitee; the response body deliberately discloses the
  // invite email so the FE can pre-fill a signup form.
  router.get('/invites/:token', (req, res) => inviteController.lookup(req, res));

  // Authenticated — caller's JWT email must match the invite. Email match
  // is validated in the controller (the JWT is the proof-of-email, gates
  // the join). principalContext sets req.principal so the controller reads
  // the principal id without a second DB round-trip.
  router.post('/invites/:token/accept', authMiddleware, principalContext(db), (req, res) => inviteController.accept(req, res));

  return router;
}
