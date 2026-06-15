// 🔴 PRESENTATION LAYER — board read routes + composition root (next-UX P3).
// Mounted at /v1 via wireBoardModule(...). Read-only + member-gated + workspaceContext (FORCEd RLS).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, workspaceContext } from '@nomik/platform';
import type { Logger } from 'winston';
import { BoardController } from './BoardController';
import { PostgresBoardRepository } from '../infrastructure/PostgresBoardRepository';

export function createBoardRoutes(controller: BoardController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);

  // GET /v1/workspaces/:id/board/tasks?goal=<uuid|none>&channel=&state=&limit=
  router.get('/workspaces/:id/board/tasks', authMiddleware, member, scoped, (req, res) =>
    controller.listTasks(req as never, res));

  return router;
}

export function wireBoardRoutes(db: Database, logger: Logger, authMiddleware: RequestHandler): Router {
  const repo = new PostgresBoardRepository(db, logger);
  const controller = new BoardController(repo, logger);
  return createBoardRoutes(controller, authMiddleware, db);
}
