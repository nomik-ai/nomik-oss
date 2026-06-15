// 🔴 PRESENTATION LAYER — Agenda surface routes + composition root.
//
// Mounted at /v1 in the Container. GET the unified time-plane (A0) + A3 writes (create / reschedule
// / cancel — native blocks OR a real provider event when `calendar` is set) — all under
// requireRole(member) + workspaceContext (FORCEd RLS). Writes additionally require an active
// workspace + a per-principal rate limit. Native blocks pass through the outbound AgendaGate (§4);
// provider write-back rides the connector dispatch (the authoritative outbound Action Gate + the
// personal-binding scope check) and mirrors the provider's response back into calendar_event.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit, principalContext, requireHuman } from '@nomik/platform';
import type { Logger } from 'winston';
import { AgendaController } from './AgendaController';
import { AgendaReadModel } from '../application/AgendaReadModel';
import { AccountAgendaReadModel } from '../application/AccountAgendaReadModel';
import { AgendaGate } from '../application/AgendaGate';
import { PostgresAgendaRepository } from '../infrastructure/PostgresAgendaRepository';
import { AgendaProviderEventWriter } from '../infrastructure/AgendaProviderEventWriter';
import type { PostgresAutonomyRepository } from '../../../infrastructure/repositories/PostgresAutonomyRepository';
import type { AuditLogService } from '../../audit/AuditLogService';

export function createAgendaRoutes(controller: AgendaController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 60, windowMs: 60_000 });
  const asPrincipal = principalContext(db);
  const humanOnly = requireHuman();

  // ── account-level (A4) — "all my time across every space", human-only, NOT workspace-scoped.
  //    asPrincipal binds app.current_principal so the read-model can list the caller's workspaces
  //    (RLS) and fan out per space. Registered before the /workspaces/:id form (distinct path). ──
  router.get('/agenda', authMiddleware, asPrincipal, humanOnly, (req, res) =>
    controller.accountTimeline(req as never, res));

  // ── read: the unified time plane (one workspace) ──
  router.get('/workspaces/:id/agenda', authMiddleware, member, scoped, (req, res) =>
    controller.timeline(req as never, res));
  // ── free/busy (A5 §3): free gaps ≥ duration, computed from the mirror ──
  router.get('/workspaces/:id/agenda/free', authMiddleware, member, scoped, (req, res) =>
    controller.findFree(req as never, res));
  // ── synced calendars + sync health (§2.2): the calendar filter + sync banner ──
  router.get('/workspaces/:id/agenda/sources', authMiddleware, member, scoped, (req, res) =>
    controller.listSources(req as never, res));
  // ── single-event detail (§13 detail panel): attendees · etag · sync_state · the held proposal ──
  router.get('/workspaces/:id/agenda/events/:eventId', authMiddleware, member, scoped, (req, res) =>
    controller.eventDetail(req as never, res));

  // ── write (A3): native block create / reschedule / cancel, through the outbound gate ──
  router.post('/workspaces/:id/agenda/events', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.createEvent(req as never, res));
  router.patch('/workspaces/:id/agenda/events/:eventId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.rescheduleEvent(req as never, res));
  router.delete('/workspaces/:id/agenda/events/:eventId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.cancelEvent(req as never, res));

  return router;
}

// Composition root — the Container adds ONE line:
// `const agendaRoutes = wireAgendaModule(dbConnection, logger, authMiddleware, { autonomy, audit })`.
export function wireAgendaModule(
  db: Database,
  logger: Logger,
  authMiddleware: RequestHandler,
  deps: { autonomy: PostgresAutonomyRepository; audit?: AuditLogService },
): Router {
  const repo = new PostgresAgendaRepository(db, logger);
  const readModel = new AgendaReadModel(repo);
  const accountReadModel = new AccountAgendaReadModel(db, readModel);
  const gate = new AgendaGate(deps.autonomy, deps.audit, logger);
  // Provider write-back rides the connector dispatch (authoritative outbound gate + scope check)
  // and mirrors the result back; repo is both the mirror sink and the binding resolver.
  const provider = new AgendaProviderEventWriter(db, repo, repo, logger);
  const controller = new AgendaController(readModel, accountReadModel, repo, gate, provider, repo, logger);
  return createAgendaRoutes(controller, authMiddleware, db);
}
