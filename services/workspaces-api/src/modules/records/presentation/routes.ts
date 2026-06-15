// 🔴 PRESENTATION LAYER — B1 Records Plane routes + composition root.
//
// Mounted at /v1 in server.ts (one line: `const recordsRoutes = wireRecordsModule(...)`).
// Every route runs under requireRole + workspaceContext (FORCEd RLS bound to the active
// workspace). Schema ops (define a type, promote a field) are OWNER-gated — a generated
// column is a shared-table schema change; record CRUD is member. Literal segments
// (`/types`, `/promote`) are registered before the `/:objectType` param routes — Express
// match order is load-bearing (same pattern as the knowledge module).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import type { Logger } from 'winston';
import { RecordsController } from './RecordsController';
import { PostgresRecordsRepository } from '../infrastructure/PostgresRecordsRepository';
import { RecordsGate } from '../application/RecordsGate';
import { RecordsLiveness, type RecordsBusPool } from '../infrastructure/RecordsLiveness';
import {
  DefineObjectTypeUseCase, CreateRecordUseCase, UpdateRecordUseCase, GetRecordUseCase,
  QueryRecordsUseCase, PromoteFieldUseCase, RevokeRecordEventUseCase, RenameFieldUseCase,
} from '../application/RecordUseCases';
import type { PostgresAutonomyRepository } from '../../../infrastructure/repositories/PostgresAutonomyRepository';
import type { AuditLogService } from '../../audit/AuditLogService';

export function createRecordsRoutes(controller: RecordsController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 60, windowMs: 60_000 });

  // ── Schema ops (owner-gated; literal segments MUST precede /:objectType) ──
  router.post('/workspaces/:id/records/types', authMiddleware, owner, scoped, active, (req, res) =>
    controller.defineObjectType(req as never, res));
  // List all types (member) — the literal `/types` precedes `/types/:objectType` AND the `/:objectType`
  // record-list route below, so neither shadows it.
  router.get('/workspaces/:id/records/types', authMiddleware, member, scoped, (req, res) =>
    controller.listObjectTypes(req as never, res));
  router.get('/workspaces/:id/records/types/:objectType', authMiddleware, member, scoped, (req, res) =>
    controller.getObjectType(req as never, res));
  // §3.7 field RENAME — the explicit old→new key op (def + data + index follow together). Owner-gated
  // like every schema op; nested under the literal `/types` so no param route can shadow it.
  router.post('/workspaces/:id/records/types/:objectType/rename-field', authMiddleware, owner, scoped, active, (req, res) =>
    controller.renameField(req as never, res));
  router.post('/workspaces/:id/records/promote', authMiddleware, owner, scoped, active, (req, res) =>
    controller.promoteField(req as never, res));
  // AGENT-CAPABILITY-GAP-AUDIT Phase 3 — agent-callable schema-change REQUEST (member floor, NOT owner;
  // agent-only inside → always holds a record.schema approval an owner approves). Literal segment, so it
  // MUST precede the /:objectType param routes below.
  router.post('/workspaces/:id/records/schema-request', authMiddleware, member, scoped, active, (req, res) =>
    controller.requestSchemaChange(req as never, res));
  // Workspace-wide agent-activity feed (R4 review) — literal `/activity` MUST precede `/:objectType`.
  router.get('/workspaces/:id/records/activity', authMiddleware, member, scoped, (req, res) =>
    controller.listActivity(req as never, res));

  // ── Record CRUD (member) ──
  router.get('/workspaces/:id/records/:objectType', authMiddleware, member, scoped, (req, res) =>
    controller.queryRecords(req as never, res));
  router.post('/workspaces/:id/records/:objectType', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.createRecord(req as never, res));
  // Bulk create / CSV import — `/:objectType/bulk` is a 2-segment path (no `POST /:objectType/:recordId`
  // route exists to shadow it). One request, many rows, best-effort per row.
  router.post('/workspaces/:id/records/:objectType/bulk', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.bulkCreateRecords(req as never, res));

  // ── Saved views (§2.5, member) — the literal `/views` segment MUST precede the /:recordId param
  //    routes below, or Express binds `:recordId = "views"`. Views are presentation prefs → no
  //    autonomy gate (unlike record writes), but writes still need an active workspace + rate limit. ──
  // Batched last-writer provenance for a set of record ids (grid/card markers, §7.4). Literal segment →
  // MUST precede the /:recordId routes below or Express binds `:recordId = "provenance"`.
  router.get('/workspaces/:id/records/:objectType/provenance', authMiddleware, member, scoped, (req, res) =>
    controller.listProvenance(req as never, res));

  router.get('/workspaces/:id/records/:objectType/views', authMiddleware, member, scoped, (req, res) =>
    controller.listViews(req as never, res));
  router.post('/workspaces/:id/records/:objectType/views', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.createView(req as never, res));
  router.patch('/workspaces/:id/records/:objectType/views/:viewId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.updateView(req as never, res));
  router.delete('/workspaces/:id/records/:objectType/views/:viewId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.deleteView(req as never, res));

  router.get('/workspaces/:id/records/:objectType/:recordId', authMiddleware, member, scoped, (req, res) =>
    controller.getRecord(req as never, res));
  router.patch('/workspaces/:id/records/:objectType/:recordId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.updateRecord(req as never, res));
  // record DELETE is intentionally NOT exposed in P0.3 (§8 defines no record_delete; destructive
  // hard-delete / GDPR erasure is a separate operational path, §7.4).

  // ── Relations + timeline (P0.4, §4/§2.4) — nested under the record ──
  router.get('/workspaces/:id/records/:objectType/:recordId/links', authMiddleware, member, scoped, (req, res) =>
    controller.listLinks(req as never, res));
  router.post('/workspaces/:id/records/:objectType/:recordId/links', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.linkRecord(req as never, res));
  router.delete('/workspaces/:id/records/:objectType/:recordId/links/:relationKind/:toRecordId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.unlinkRecord(req as never, res));
  router.get('/workspaces/:id/records/:objectType/:recordId/events', authMiddleware, member, scoped, (req, res) =>
    controller.listEvents(req as never, res));
  router.post('/workspaces/:id/records/:objectType/:recordId/comments', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.addComment(req as never, res));
  // Undo a recorded edit (compensating write) — the timeline "Revoke" affordance (R4 §2.3). Member-gated;
  // the use-case restores only fields unchanged since, so it never clobbers a newer edit.
  router.post('/workspaces/:id/records/:objectType/:recordId/revoke', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.revokeEvent(req as never, res));

  return router;
}

// Composition root — server.ts adds ONE line:
// `const recordsRoutes = wireRecordsModule(dbConnection, logger, authMiddleware)`.
export function wireRecordsModule(
  db: Database,
  logger: Logger,
  authMiddleware: RequestHandler,
  deps: { autonomy: PostgresAutonomyRepository; audit?: AuditLogService; bus?: RecordsBusPool },
): Router {
  const repo = new PostgresRecordsRepository(db, logger);
  const gate = new RecordsGate(deps.autonomy, deps.audit, logger);
  const liveness = new RecordsLiveness(deps.bus, logger); // §7.4 record.changed firehose (best-effort)
  const updateUseCase = new UpdateRecordUseCase(repo);
  const controller = new RecordsController(
    new DefineObjectTypeUseCase(repo, logger),
    new CreateRecordUseCase(repo),
    updateUseCase,
    new GetRecordUseCase(repo),
    new QueryRecordsUseCase(repo),
    new PromoteFieldUseCase(repo),
    new RevokeRecordEventUseCase(repo, updateUseCase),
    new RenameFieldUseCase(repo, logger),
    repo,
    gate,
    logger,
    liveness,
    db,
  );
  return createRecordsRoutes(controller, authMiddleware, db);
}
