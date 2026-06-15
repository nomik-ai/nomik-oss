// 🔴 PRESENTATION LAYER - WS6 knowledge routes.
//
// Mount target: /v1/workspaces/:id/knowledge/* via the workspace router (added
// in server.ts as a separate session — see commit message for the wiring note).
// Every route runs under requireRole + workspaceContext (FORCEd RLS bound to
// the active workspace). The promotion-resolve route is owner-gated; the
// `// TODO(WS11)` in PromoteKnowledgeUseCase is the swap point for the full
// `can(principal, 'knowledge.promote', ctx)` gate when the engine lands.

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import { KnowledgeController } from './KnowledgeController';

export function createKnowledgeRoutes(
  controller: KnowledgeController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const owner = requireRole(db, 'owner', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limitWriteByPrincipal = rateLimit({ by: 'principal', max: 30, windowMs: 60_000 });
  const limitWriteByWorkspace = rateLimit({ by: 'workspace', max: 120, windowMs: 60_000 });

  // GET /v1/workspaces/:id/knowledge/search?q=&k=&type=
  router.get('/workspaces/:id/knowledge/search', authMiddleware, member, scoped, (req, res) =>
    controller.searchKnowledge(req as any, res));

  // GET /v1/workspaces/:id/knowledge/skill-hint?q=&k= — semantic skill selection (vector-only,
  // type='skill'). Powers the agent worker's relevance-ranked skill_list. Literal segment, so it
  // MUST precede the `/:itemId` param route (Express order is load-bearing, same as the browse GETs).
  router.get('/workspaces/:id/knowledge/skill-hint', authMiddleware, member, scoped, (req, res) =>
    controller.skillHint(req as any, res));

  // ── Browse surface ──────────────────────────────────────────────────────
  // These literal/base GETs MUST precede the `/:itemId` param route below, or
  // Express captures 'counts'/'promotions' as an itemId. Order is load-bearing.

  // GET /v1/workspaces/:id/knowledge?type=&status=&scope=&limit=&cursor_ts=&cursor_id=
  // Keyset-paginated browse (search returns [] on empty `q`; this is the tree).
  router.get('/workspaces/:id/knowledge', authMiddleware, member, scoped, (req, res) =>
    controller.listKnowledge(req as any, res));

  // GET /v1/workspaces/:id/knowledge/counts?status= — per-type counts for the rail.
  router.get('/workspaces/:id/knowledge/counts', authMiddleware, member, scoped, (req, res) =>
    controller.countKnowledge(req as any, res));

  // GET /v1/workspaces/:id/knowledge/promotions?status= — review queue (member-
  // readable; resolve stays owner-gated below).
  router.get('/workspaces/:id/knowledge/promotions', authMiddleware, member, scoped, (req, res) =>
    controller.listPromotions(req as any, res));

  // GET /v1/workspaces/:id/knowledge/:itemId — full body fetch. Phase 2
  // pre-condition for the agent-runtime `kb_open` HTTP cutover.
  router.get('/workspaces/:id/knowledge/:itemId', authMiddleware, member, scoped, (req, res) =>
    controller.getKnowledge(req as any, res));

  // POST /v1/workspaces/:id/knowledge — { type, body, title?, tags?, scope?, agentId? }
  router.post('/workspaces/:id/knowledge', authMiddleware, member, scoped, active, limitWriteByPrincipal, limitWriteByWorkspace, (req, res) =>
    controller.writeKnowledge(req as any, res));

  // PATCH /v1/workspaces/:id/knowledge/:itemId — partial update body/title/tags.
  // type + scope IMMUTABLE (422). Phase 2 pre-condition for `kb_add_gotcha`
  // (agent reads via GET, appends a Gotchas section, sends PATCH).
  router.patch('/workspaces/:id/knowledge/:itemId', authMiddleware, member, scoped, active, limitWriteByPrincipal, (req, res) =>
    controller.updateKnowledge(req as any, res));

  // DELETE /v1/workspaces/:id/knowledge/:itemId  (retire — soft delete)
  router.delete('/workspaces/:id/knowledge/:itemId', authMiddleware, member, scoped, active, (req, res) =>
    controller.retireKnowledge(req as any, res));

  // POST /v1/workspaces/:id/knowledge/promotions — { learningId, rationale }
  router.post('/workspaces/:id/knowledge/promotions', authMiddleware, member, scoped, active, limitWriteByPrincipal, (req, res) =>
    controller.proposePromotion(req as any, res));

  // POST /v1/workspaces/:id/knowledge/promotions/:promotionId/(approve|deny)
  // OWNER-gated until WS11's gate engine; see PromoteKnowledgeUseCase TODO.
  // G23 — an approve fans out to agent learning (fleet ingest); pause when killswitch'd.
  router.post('/workspaces/:id/knowledge/promotions/:promotionId/:decision', authMiddleware, owner, scoped, active, (req, res) =>
    controller.resolvePromotion(req as any, res));

  // POST /v1/workspaces/:id/knowledge/reembed — owner-gated backfill (memory-retrieval-1 / F8).
  // Re-embeds this workspace's migration-183 'legacy-unknown' rows so historical canon rejoins the
  // hosted vector leg. Idempotent; safe to re-run.
  router.post('/workspaces/:id/knowledge/reembed', authMiddleware, owner, scoped, active, (req, res) =>
    controller.reembedKnowledge(req as any, res));

  return router;
}

// Composition moved to ../application/KnowledgeModule (the single construction
// site). server.ts builds `new KnowledgeModule(...)` and mounts `.routes(auth)`.
