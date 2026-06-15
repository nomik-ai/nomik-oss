// 🔴 PRESENTATION LAYER — WS5 voice PR1: route builders.
//
// Per-route middleware mounting (matches oracle-quota + connectors routes): no
// router.use() at the sub-router root. Workspace-scoped routes mount
// authMiddleware + requireRole('member') + workspaceContext(db) so req.ctx +
// the RLS GUC are bound. The LiveKit webhook is UNAUTHENTICATED at the JWT
// layer (LiveKit-signed) — mounted as a plain route in server.ts, not here.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext, requireWorkspaceActive } from '@nomik/platform';
import type { VoiceNumberController } from '../controllers/VoiceNumberController';
import type { CallController } from '../controllers/CallController';
import type { RoomController } from '../controllers/RoomController';

/** /v1/voice/numbers/* — number lifecycle. */
export function createVoiceNumberRoutes(
  controller: VoiceNumberController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();
  const member = requireRole(db, 'member');
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.post('/voice/numbers', authMiddleware, member, scoped, active, (req, res) => controller.provision(req, res));
  router.get('/voice/numbers', authMiddleware, member, scoped, (req, res) => controller.list(req, res));
  router.get('/voice/numbers/:id', authMiddleware, member, scoped, (req, res) => controller.get(req, res));
  router.patch('/voice/numbers/:id', authMiddleware, member, scoped, active, (req, res) => controller.update(req, res));
  router.post('/voice/numbers/:id/release', authMiddleware, member, scoped, active, (req, res) => controller.release(req, res));

  return router;
}

/** /v1/calls/* — outbound call back-compat surface. */
export function createCallRoutes(
  controller: CallController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();
  const member = requireRole(db, 'member');
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.post('/calls', authMiddleware, member, scoped, active, (req, res) => controller.place(req, res));
  router.get('/calls', authMiddleware, member, scoped, (req, res) => controller.list(req, res));
  router.get('/calls/:id', authMiddleware, member, scoped, (req, res) => controller.get(req, res));

  return router;
}

/** /v1/voice/rooms/* — browser room-join token (WS5 PR2). */
export function createVoiceRoomRoutes(
  controller: RoomController,
  authMiddleware: RequestHandler,
  db: Database,
): Router {
  const router = Router();
  const member = requireRole(db, 'member');
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  router.post('/voice/rooms/:channelId/join', authMiddleware, member, scoped, active, (req, res) => controller.join(req, res));

  return router;
}
