// 🔴 PRESENTATION LAYER — C0 Context Manager routes + composition root.
//
// Mounted at /v1 in server.ts (one line: `wireContextModule(...)`). Every route runs under
// requireRole + workspaceContext (FORCEd RLS bound to the active workspace). The Context
// Manager is the owner's PRIVATE management surface (CM3) — lifecycle ops (create · update ·
// archive · merge · split · discover) are OWNER-gated; reads + membership tagging are member-
// gated (the owner is a member of their own space; the sweep/app tags records as the owner).
// Literal segments (`/contexts`, `/records`) precede the `/:contextId` / `/:recordId` param
// routes — Express match order is load-bearing (same pattern as records/knowledge).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import type { Logger } from 'winston';
import { ContextController } from './ContextController';
import { SweepController } from './SweepController';
import { ProjectionController } from './ProjectionController';
import { GrantController } from './GrantController';
import { NeedsYouController } from './NeedsYouController';
import { FlywheelController } from './FlywheelController';
import { FactsController } from './FactsController';
import { PostgresContextRepository } from '../infrastructure/PostgresContextRepository';
import { PostgresProjectionReader } from '../infrastructure/PostgresProjectionReader';
import { PostgresNeedsYouSource } from '../infrastructure/PostgresNeedsYouSource';
import { ProjectContext } from '../application/ProjectContext';
import { ProjectContextUseCase } from '../application/ProjectContextUseCase';
import { NeedsYouUseCase } from '../application/NeedsYou';
import { ChaseOverdueInvoiceUseCase } from '../application/ChaseOverdueInvoice';
import { PostgresContextGrantRepository } from '../infrastructure/PostgresContextGrantRepository';
import { ActionApprovalService } from '../../approvals/ActionApprovalService';
import type { AuditLogService } from '../../audit/AuditLogService';
import {
  CreateContextUseCase, UpdateContextUseCase, ArchiveContextUseCase,
  MergeContextsUseCase, SplitContextUseCase, DiscoverAndProposeContextsUseCase,
} from '../application/ContextUseCases';

export function createContextRoutes(controller: ContextController, sweep: SweepController, projection: ProjectionController, grant: GrantController, needsYou: NeedsYouController, flywheel: FlywheelController, facts: FactsController, authMiddleware: RequestHandler, db: Database): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWrite = rateLimit({ by: 'principal', max: 60, windowMs: 60_000 });

  // ── B0 Context Genesis sweep (owner-gated SSE; the binding/vault reads ride the RLS GUC) ──
  router.get('/workspaces/:id/context/sweep', authMiddleware, owner, scoped, active, (req, res) =>
    sweep.sweep(req as never, res));

  // ── F3 projection — the SINGLE awareness read path (members + agents; never the raw graph) ──
  router.get('/workspaces/:id/context/project', authMiddleware, member, scoped, (req, res) =>
    projection.project(req as never, res));
  // B+C the engagement dossier (built on the clamped projection) — literal `/dossier` precedes `/:contextId`.
  router.get('/workspaces/:id/context/contexts/:contextId/dossier', authMiddleware, member, scoped, (req, res) =>
    projection.dossier(req as never, res));

  // ── B3 needs-you (G7) — the engagement surface + the one gated win ──
  // GET ranks the needs-you list (human reach-ins first); POST proposes the overdue-invoice chase
  // through the fail-closed gate (the engagement agent drafts it → exactly one human approval; the
  // literal /chase segment precedes nothing else, but stays owner-gated as it raises a consequential action).
  router.get('/workspaces/:id/context/needs-you', authMiddleware, member, scoped, (req, res) =>
    needsYou.list(req as never, res));
  // P3 — the frontier comprehension pass: distilled set → DeepSeek → re-ranked, fresh summaries. Owner-
  // gated (reads bodies under the §7.1 readonly grant); the literal /live segment precedes the chase POST.
  router.get('/workspaces/:id/context/needs-you/live', authMiddleware, owner, scoped, (req, res) =>
    needsYou.live(req as never, res));
  // The read-cache the last sweep persisted (ranked needs-you + money) — member-gated, instant + durable.
  router.get('/workspaces/:id/context/needs-you/snapshot', authMiddleware, member, scoped, (req, res) =>
    needsYou.snapshot(req as never, res));
  router.post('/workspaces/:id/context/needs-you/chase', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    needsYou.chaseInvoice(req as never, res));

  // ── Owner-confirmed HOUSEHOLD — the owner blesses an address as own-side (never the counterpart), the
  //    correction for a spouse the structural ≥2-token rule misses. List is member-read; writes owner-gated. ──
  router.get('/workspaces/:id/context/household', authMiddleware, member, scoped, (req, res) =>
    needsYou.listHousehold(req as never, res));
  router.post('/workspaces/:id/context/household', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    needsYou.addHousehold(req as never, res));
  router.delete('/workspaces/:id/context/household/:email', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    needsYou.removeHousehold(req as never, res));

  // ── Step 9 confirm-flow — the owner blesses/rejects the PROPOSED facts the engine produced (RD2). The
  //    literal `/facts` precedes the `/facts/:factId/*` verbs; list is member-read, transitions are owner. ──
  router.get('/workspaces/:id/context/facts', authMiddleware, member, scoped, (req, res) =>
    facts.list(req as never, res));
  router.post('/workspaces/:id/context/facts/:factId/confirm', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    facts.confirm(req as never, res));
  router.post('/workspaces/:id/context/facts/:factId/dismiss', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    facts.dismiss(req as never, res));

  // ── Per-user LEARNED lexicon — the owner confirms/dismisses the typed-per-domain verdicts (the path off
  //    static bank/health/saas dictionaries). Literal `/domains` precedes the `/domains/:domain/*` verbs. ──
  router.get('/workspaces/:id/context/domains', authMiddleware, member, scoped, (req, res) =>
    facts.listDomains(req as never, res));
  // D — "who runs your life": the typed + enriched providers (bank/lawyer/landlord/…). Member-read.
  router.get('/workspaces/:id/context/providers', authMiddleware, member, scoped, (req, res) =>
    facts.listProviders(req as never, res));
  router.post('/workspaces/:id/context/domains/:domain/confirm', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    facts.confirmDomain(req as never, res));
  router.post('/workspaces/:id/context/domains/:domain/dismiss', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    facts.dismissDomain(req as never, res));

  // ── B4 connect-more flywheel (G5b / CM4) — connecting a tool enriches its context (owner-gated) ──
  router.post('/workspaces/:id/context/connect-more', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    flywheel.connectMore(req as never, res));

  // ── F5 ContextGrant management (owner-gated; revoke is instant + quarantines, §10.4-b) ──
  // CM5 awareness table — the live grant ledger (who is aware of / acts within which contexts). Member-
  // read (a workspace governance fact); the literal GET precedes the `/:grantId/*` verbs below.
  router.get('/workspaces/:id/context/grants', authMiddleware, member, scoped, (req, res) =>
    grant.list(req as never, res));
  router.post('/workspaces/:id/context/grants', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    grant.create(req as never, res));
  router.post('/workspaces/:id/context/grants/purge-quarantined', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    grant.purge(req as never, res));
  router.post('/workspaces/:id/context/grants/:grantId/revoke', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    grant.revoke(req as never, res));

  // ── Discovery (owner-gated; the seam B0's sweep calls in-process) ──
  router.post('/workspaces/:id/context/discover', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.discoverContexts(req as never, res));

  // ── Genesis reset (owner-gated, DESTRUCTIVE) — wipe this workspace's genesis graph + caches so
  //    the onboarding sweep re-runs from scratch. RLS-fenced + atomic in the repo. ──
  router.post('/workspaces/:id/context/reset', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.resetGenesis(req as never, res));

  // ── Owner CORRECTION of "what they are to you" — the per-email relation-role override (proposed→fixed,
  //    mig 244). List is member-read; the set is owner-gated. Literal /relations precedes the /:email param. ──
  router.get('/workspaces/:id/context/relations', authMiddleware, member, scoped, (req, res) =>
    controller.listRelations(req as never, res));
  router.post('/workspaces/:id/context/relations/:email', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.setRelation(req as never, res));

  // ── Record-membership routes (literal `/records` MUST precede `/contexts/:contextId`) ──
  router.get('/workspaces/:id/context/records/:recordId/contexts', authMiddleware, member, scoped, (req, res) =>
    controller.listContextsForRecord(req as never, res));
  router.put('/workspaces/:id/context/records/:recordId/contexts', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.setRecordContexts(req as never, res));

  // ── Context node CRUD ──
  router.get('/workspaces/:id/context/contexts', authMiddleware, member, scoped, (req, res) =>
    controller.listContexts(req as never, res));
  router.post('/workspaces/:id/context/contexts', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.createContext(req as never, res));
  // P3 self-naming — literal `/contexts/name` precedes `/contexts/:contextId`. Owner-gated (it relabels).
  router.post('/workspaces/:id/context/contexts/name', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.name(req as never, res));

  // Lifecycle verbs — the literal action segments precede the bare `/:contextId`.
  router.post('/workspaces/:id/context/contexts/:contextId/archive', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.archiveContext(req as never, res));
  router.post('/workspaces/:id/context/contexts/:contextId/merge', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.mergeContext(req as never, res));
  router.post('/workspaces/:id/context/contexts/:contextId/split', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.splitContext(req as never, res));

  // Membership under a context (literal `/records` precedes the param-less GET/PATCH below).
  router.get('/workspaces/:id/context/contexts/:contextId/records', authMiddleware, member, scoped, (req, res) =>
    controller.listRecordsInContext(req as never, res));
  router.post('/workspaces/:id/context/contexts/:contextId/records/:recordId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.addMembership(req as never, res));
  router.delete('/workspaces/:id/context/contexts/:contextId/records/:recordId', authMiddleware, member, scoped, active, limitWrite, (req, res) =>
    controller.removeMembership(req as never, res));

  router.get('/workspaces/:id/context/contexts/:contextId', authMiddleware, member, scoped, (req, res) =>
    controller.getContext(req as never, res));
  router.patch('/workspaces/:id/context/contexts/:contextId', authMiddleware, owner, scoped, active, limitWrite, (req, res) =>
    controller.updateContext(req as never, res));

  return router;
}

// Composition root — server.ts adds ONE line via the Container.
export function wireContextModule(db: Database, logger: Logger, authMiddleware: RequestHandler, deps: { audit?: AuditLogService } = {}): Router {
  const repo = new PostgresContextRepository(db, logger);
  const controller = new ContextController(
    new CreateContextUseCase(repo),
    new UpdateContextUseCase(repo),
    new ArchiveContextUseCase(repo),
    new MergeContextsUseCase(repo),
    new SplitContextUseCase(repo),
    new DiscoverAndProposeContextsUseCase(repo, logger),
    repo,
    logger,
  );
  const sweep = new SweepController(db, logger);
  // F3 — the projection read path. ProjectContext reads the graph ONLY through PostgresProjectionReader.
  // F5 — an agent's mandate comes from its effective ContextGrants; the access-log emits via audit.
  const projector = new ProjectContext(new PostgresProjectionReader(db, logger), logger);
  const grants = new PostgresContextGrantRepository(db, logger);
  const projection = new ProjectionController(new ProjectContextUseCase(repo, projector, grants, deps.audit, logger), repo, logger, db);
  const grant = new GrantController(grants, deps.audit, logger);
  // B3 — the engagement surface: the needs-you read + the one gated win. The chase rides the existing
  // fail-closed approval path (ActionApprovalService); the needs-you read uses the encapsulated graph SQL.
  const approvals = new ActionApprovalService(db, logger);
  const chase = new ChaseOverdueInvoiceUseCase(approvals.approvals, deps.audit, logger);
  const needsYou = new NeedsYouController(new NeedsYouUseCase(new PostgresNeedsYouSource(db, logger)), chase, logger, db);
  // B4 — the connect-more flywheel: connecting a discovered tool enriches its context (a grows delta).
  const flywheel = new FlywheelController(repo, deps.audit, logger);
  // Step 9 — the owner's confirm/dismiss judgment over the engine's proposed facts (graph edges).
  const facts = new FactsController(db, logger);
  return createContextRoutes(controller, sweep, projection, grant, needsYou, flywheel, facts, authMiddleware, db);
}
