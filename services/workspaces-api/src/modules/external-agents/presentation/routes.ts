// 🔴 PRESENTATION LAYER — external-agent routes + composition root (next-UX P4).
//
// Mounted at /v1 in server.ts via wireExternalAgentsModule(...). Every route runs requireRole +
// workspaceContext (FORCEd RLS bound to the active workspace). Registering / revoking a binding is a
// powerful, outward-facing op (the platform will dispatch to that endpoint) → ADMIN-gated, like a
// connector grant; reads are member-level. The literal `/external-agents` precedes `/:externalAgentId`,
// so no Express match-order hazard.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import type { Logger } from 'winston';
import { ExternalAgentController } from './ExternalAgentController';
import { PostgresExternalAgentRepository } from '../infrastructure/PostgresExternalAgentRepository';

export function createExternalAgentRoutes(controller: ExternalAgentController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const admin = requireRole(db, 'admin', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 30, windowMs: 60_000 });

  router.get('/workspaces/:id/external-agents', authMiddleware, member, scoped, (req, res) =>
    controller.listAgents(req as never, res));
  router.post('/workspaces/:id/external-agents', authMiddleware, admin, scoped, active, limitWrite, (req, res) =>
    controller.registerAgent(req as never, res));
  // AGENT-CAPABILITY-GAP-AUDIT Phase 6 — agent-callable register/revoke REQUEST (member floor; agent-only
  // inside → holds an external_agent.manage approval an admin approves). Literal segment before /:externalAgentId.
  router.post('/workspaces/:id/external-agents/request', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.requestAgentChange(req as never, res));
  router.get('/workspaces/:id/external-agents/:externalAgentId', authMiddleware, member, scoped, (req, res) =>
    controller.getAgent(req as never, res));
  router.post('/workspaces/:id/external-agents/:externalAgentId/revoke', authMiddleware, admin, scoped, active, limitWrite, (req, res) =>
    controller.revokeAgent(req as never, res));

  return router;
}

// Composition root — server.ts adds ONE line: `wireExternalAgentsModule(dbConnection, logger, authMiddleware)`.
export function wireExternalAgentsModule(db: Database, logger: Logger, authMiddleware: RequestHandler): Router {
  const repo = new PostgresExternalAgentRepository(db, logger);
  const controller = new ExternalAgentController(repo, logger, db);
  return createExternalAgentRoutes(controller, authMiddleware, db);
}
