// 🔴 PRESENTATION LAYER — goal CRUD routes + composition root (next-UX P2).
//
// Mounted at /v1 in server.ts via wireGoalsModule(...). Every route runs requireRole('member') +
// workspaceContext (FORCEd RLS bound to the active workspace); writes add `active` + a write
// limiter. Goal CRUD is member-level — proposing/refining a goal is collaborative; the charter/ALIGN
// activation gate is a later governance increment. The literal `/goals` segment naturally precedes
// `/goals/:goalId`, so no match-order hazard.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import type { Logger } from 'winston';
import { GoalController } from './GoalController';
import { PostgresGoalRepository } from '../infrastructure/PostgresGoalRepository';

export function createGoalRoutes(controller: GoalController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  // Goal achievement is PLATFORM-READ — recording a trusted metric reading rebinds
  // the comparator the close path self-grades against, so an agent must never reach
  // it (a prompt-injected agent could fabricate "goal achieved"). 403s agents at the boundary.
  const humanOnly = requireHuman();
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 60, windowMs: 60_000 });

  router.get('/workspaces/:id/goals', authMiddleware, member, scoped, (req, res) =>
    controller.listGoals(req as never, res));
  router.post('/workspaces/:id/goals', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.createGoal(req as never, res));
  // Literal segment BEFORE /:goalId — Express match order is load-bearing.
  router.get('/workspaces/:id/goals/rollups', authMiddleware, member, scoped, (req, res) =>
    controller.listRollups(req as never, res));
  router.get('/workspaces/:id/goals/:goalId', authMiddleware, member, scoped, (req, res) =>
    controller.getGoal(req as never, res));
  // The HUB read (frame #f9) — windows + feed over the goal_id spine, one round-trip.
  router.get('/workspaces/:id/goals/:goalId/hub', authMiddleware, member, scoped, (req, res) =>
    controller.getHub(req as never, res));
  // The recursive container rollup — this goal/project's subtree (own + all descendants) aggregated.
  router.get('/workspaces/:id/goals/:goalId/rollup', authMiddleware, member, scoped, (req, res) =>
    controller.getSubtreeRollup(req as never, res));
  router.patch('/workspaces/:id/goals/:goalId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.updateGoal(req as never, res));
  // next-UX P3 — close a goal with a 2-D verdict (the only path to a terminal status). Member-level:
  // recording the outcome is collaborative; the verdict itself is server-computed, not client-asserted.
  router.post('/workspaces/:id/goals/:goalId/close', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.closeGoal(req as never, res));
  // Record a trusted metric reading (manual/connector source) — the platform writing a measured value
  // that the close path later reads for the achievement axis. Distinct suffix → no match-order hazard.
  router.post('/workspaces/:id/goals/:goalId/metric/readings', authMiddleware, member, humanOnly, scoped, active, limitWrite, (req, res) =>
    controller.recordMetricReading(req as never, res));

  return router;
}

// Composition root — server.ts adds ONE line: `wireGoalsModule(dbConnection, logger, authMiddleware)`.
export function wireGoalsModule(db: Database, logger: Logger, authMiddleware: RequestHandler): Router {
  const repo = new PostgresGoalRepository(db, logger);
  const controller = new GoalController(repo, logger);
  return createGoalRoutes(controller, authMiddleware, db);
}
