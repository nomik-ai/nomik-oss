// 🔴 PRESENTATION LAYER - WS6 knowledge surface.
//
// Routes are mounted at /v1/workspaces/:id/knowledge/* in routes.ts and run
// under requireRole + workspaceContext (FORCEd RLS bound to the active
// workspace). Promotion-resolve is owner-gated at the route level until WS11
// lands; the use case carries the second-belt check.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest } from '@nomik/platform';
import { CapabilityDeniedError } from '../application/PromoteKnowledgeUseCase';
import type { Logger } from 'winston';
import type { SearchKnowledgeUseCase } from '../application/SearchKnowledgeUseCase';
import type { WriteKnowledgeUseCase } from '../application/WriteKnowledgeUseCase';
import type { PromoteKnowledgeUseCase } from '../application/PromoteKnowledgeUseCase';
import type { ReembedKnowledgeUseCase } from '../application/ReembedKnowledgeUseCase';
import type { KnowledgeRepository } from '../domain/KnowledgeRepository';
import type { KnowledgeType, KnowledgeScope, KnowledgeStatus, PromotionStatus } from '../domain/types';

const WRITE_TYPES: KnowledgeType[] = ['memory', 'learning', 'gotcha', 'skill', 'retro'];
const SEARCH_TYPES: KnowledgeType[] = [...WRITE_TYPES, 'standard'];
// 'superseded' — browse-only lineage view (the S2 dedup ladder's audit trail); recall stays active-only.
const KNOWLEDGE_STATUSES: KnowledgeStatus[] = ['active', 'retired', 'superseded'];
const KNOWLEDGE_SCOPES: KnowledgeScope[] = ['agent', 'workspace', 'fleet'];
const PROMOTION_STATUSES: PromotionStatus[] = ['pending', 'approved', 'denied'];

const LIST_DEFAULT_LIMIT = 30;
const LIST_MAX_LIMIT = 100;
const PROMOTIONS_MAX = 100;

// ROOT-3a (COGNITIVE-PRIMITIVES-AUDIT.md §2.2) — the MCP `.strict()` schema pins
// scope/agentId at the TOOL layer, but agents run with a shell + a readable token
// and can `curl` this surface directly, bypassing the pin. So the HTTP boundary —
// not the tool — must be authoritative: for an agent principal, private/agent
// access is bound to the caller's OWN agent metadata id (req.agent.agentId =
// the value the MCP stores in knowledge_item.agent_id), and an explicit DIFFERENT
// agentId is rejected unless the principal is the Oracle (chief-of-staff curation).
// Humans / admin tools may set agentId freely (org-wiki / backoffice surface).
//
// Oracle discriminator: only the Oracle actor carries oracle-only capabilities
// (member_context.* are actors:['oracle'] in @nomik/platform/capabilities); a
// specialist agent's JWT never includes them. Checking the capability set off the
// principal is the same signal can(principal, ...) uses — no extra round-trip.
const ORACLE_ONLY_CAPABILITIES = ['member_context.update_model', 'member_context.assemble_starter', 'member_context.nudge'];

function isOraclePrincipal(principal: AuthzRequest['principal']): boolean {
  if (!principal || principal.type !== 'agent') return false;
  const caps = principal.capabilities;
  return Array.isArray(caps) && caps.some((c) => ORACLE_ONLY_CAPABILITIES.includes(c));
}

// S8 (scoped messages, gaps/03) — the READING identity for the audience filter: agents read as
// their agent metadata id (the id a scoped message's visibleTo carries — same id ROOT-3a binds),
// humans as their principal id. requireRole guarantees a principal on every mounted route; the
// undefined fallthrough is the fail-closed branch (channel-wide rows only), never an error path.
function viewerOf(req: AuthzRequest): string | undefined {
  const p = req.principal;
  return p?.type === 'agent' ? p.agentId : p?.id;
}

// A non-UUID `:itemId` (e.g. an agent passing a skill *title* instead of the id
// from knowledge_search) reaches `WHERE id = $1` against a uuid column and the
// resulting `22P02 invalid input syntax for type uuid` was caught and surfaced
// as a generic 500 — the same bug class already guarded in NotificationController
// / AuditController / AgentController. Validate at the boundary instead. Permissive
// 8-4-4-4-12 hex (matches AuditController) so a legitimately stored non-v4 uuid is
// never false-rejected; the job here is only to reject clearly-non-uuid strings.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === 'string' ? parseInt(raw, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, n));
}

export class KnowledgeController {
  constructor(
    private readonly search: SearchKnowledgeUseCase,
    private readonly write: WriteKnowledgeUseCase,
    private readonly promote: PromoteKnowledgeUseCase,
    private readonly reembed: ReembedKnowledgeUseCase,
    private readonly repo: KnowledgeRepository,
    private readonly logger: Logger
  ) {}

  // POST /knowledge/reembed — owner-gated backfill (memory-retrieval-1 / F8). Re-embeds this
  // workspace's migration-183 'legacy-unknown' rows so historical canon rejoins the hosted vector
  // leg. Synchronous + idempotent (keyset-paged); safe to re-run if it times out on a large corpus.
  async reembedKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const result = await this.reembed.execute(workspaceId);
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge reembed failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to re-embed knowledge', req.path, requestId));
    }
  }

  async searchKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const k = typeof req.query.k === 'string' ? parseInt(req.query.k, 10) : undefined;
      const type = typeof req.query.type === 'string' ? (req.query.type as KnowledgeType) : undefined;
      if (type && !SEARCH_TYPES.includes(type)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `type`', req.path,
          [{ field: 'type', message: `type must be one of: ${SEARCH_TYPES.join(', ')}`, code: 'INVALID_VALUE', value: type }],
          requestId));
        return;
      }
      // Scope pushdown (D-BUG-3): the MCP server injects the wire-name scope ('private' for
      // memory_search, 'shared' for knowledge_search) + forwards the calling agent's id from its
      // process env. Both are server-side / agent-unsettable (the .strict() tool schema rejects
      // them at the tool boundary). Absent → no scope filter (back-compat for direct callers).
      const scope = req.query.scope === 'private' || req.query.scope === 'shared' ? req.query.scope : undefined;
      let agentId = typeof req.query.agentId === 'string' ? req.query.agentId : undefined;
      // ROOT-3a — for a PRIVATE search by an agent principal, bind agentId to the
      // caller server-side; a different explicit id is the cross-agent read-leak
      // vector and is 403'd (unless Oracle). Non-private scopes carry no agentId
      // predicate, so there's nothing to bind.
      if (scope === 'private' && req.principal?.type === 'agent') {
        const ownAgentId = req.principal.agentId;
        if (agentId && agentId !== ownAgentId && !isOraclePrincipal(req.principal)) {
          res.setHeader('Content-Type', 'application/problem+json');
          res.status(403).json(ApiResponse.forbiddenProblem(
            'An agent may only search its own private memory; cross-agent reads require the Oracle.',
            req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
          return;
        }
        if (!isOraclePrincipal(req.principal)) agentId = ownAgentId;
      }
      const hits = await this.search.execute(workspaceId, { query: q, k, type, scope, agentId, viewerPrincipalId: viewerOf(req) });
      // S3 — fire-and-forget: mark the returned rows as just-accessed (recency+frequency for the
      // decay blend). Best-effort, runs in its own workspace scope; never blocks or fails the search.
      void this.repo.touchAccessed(workspaceId, hits.map((h) => h.item.id)).catch(() => { /* best-effort */ });
      res.status(200).json(ApiResponse.success({ hits, count: hits.length }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge search failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to search knowledge', req.path, requestId));
    }
  }

  // GET /knowledge/skill-hint?q=<turn>&k=5 — SOTA semantic skill SELECTION for the agent worker.
  // Vector-only cosine over type='skill' (the keyword leg is non-discriminative for selection); the
  // worker passes the current turn and ranks/abstains by the returned cosine scores so `skill_list`
  // surfaces the RELEVANT skill first instead of all-of-them flat. Fixes the selection drift
  // (L-baseline-seeding-skill-selection-drift). No abstain floor here — the floor is the caller's
  // policy; we return the scored top-k so the worker can apply it. Read-only, never throws to 500
  // on an empty corpus (returns []).
  async skillHint(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const k = typeof req.query.k === 'string' ? Math.max(1, Math.min(10, parseInt(req.query.k, 10) || 5)) : 5;
      // Phase 3b: `reranked`+`governing` carry the cross-lingual cross-encoder decision (margin gate);
      // the worker pushes hits[0] when governing, else applies its cosine floors (reranked=false).
      const { embedded, reranked, governing, hits } = await this.search.skillHint(workspaceId, q, k);
      res.status(200).json(ApiResponse.success({ embedded, reranked, governing, hits, count: hits.length }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge skill-hint failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to compute skill hint', req.path, requestId));
    }
  }

  // Browse — keyset-paginated list by type/status/scope. Powers the org-wiki
  // tree (no query string, unlike search which abstains on empty `q`).
  async listKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const type = typeof req.query.type === 'string' ? (req.query.type as KnowledgeType) : undefined;
      if (type && !SEARCH_TYPES.includes(type)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `type`', req.path,
          [{ field: 'type', message: `type must be one of: ${SEARCH_TYPES.join(', ')}`, code: 'INVALID_VALUE', value: type }],
          requestId));
        return;
      }
      const status = typeof req.query.status === 'string' ? (req.query.status as KnowledgeStatus) : 'active';
      if (!KNOWLEDGE_STATUSES.includes(status)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `status`', req.path,
          [{ field: 'status', message: `status must be one of: ${KNOWLEDGE_STATUSES.join(', ')}`, code: 'INVALID_VALUE', value: status }],
          requestId));
        return;
      }
      const scope = typeof req.query.scope === 'string' ? (req.query.scope as KnowledgeScope) : undefined;
      if (scope && !KNOWLEDGE_SCOPES.includes(scope)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `scope`', req.path,
          [{ field: 'scope', message: `scope must be one of: ${KNOWLEDGE_SCOPES.join(', ')}`, code: 'INVALID_VALUE', value: scope }],
          requestId));
        return;
      }
      const limit = parseLimit(req.query.limit, LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT);
      const cursorTs = req.query.cursor_ts;
      const cursorId = req.query.cursor_id;
      const cursor = typeof cursorTs === 'string' && typeof cursorId === 'string'
        ? { createdAt: cursorTs, id: cursorId }
        : null;
      // ROOT-3a (parity with searchKnowledge) — a scope='agent' list (memory_list) by an agent
      // principal is bound to its OWN notes server-side. Agent-private rows carry `audience IS NULL`,
      // so without this an agent listing scope='agent' would see EVERY agent's private notes; an
      // explicit divergent agentId is the cross-agent read-leak vector and is 403'd unless the
      // principal is the Oracle. Humans/admin tools may set agentId freely (glass-box wiki surface).
      let agentId = typeof req.query.agentId === 'string' ? req.query.agentId : undefined;
      if (scope === 'agent' && req.principal?.type === 'agent') {
        const ownAgentId = req.principal.agentId;
        if (agentId && agentId !== ownAgentId && !isOraclePrincipal(req.principal)) {
          res.setHeader('Content-Type', 'application/problem+json');
          res.status(403).json(ApiResponse.forbiddenProblem(
            'An agent may only list its own private memory; cross-agent reads require the Oracle.',
            req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
          return;
        }
        if (!isOraclePrincipal(req.principal)) agentId = ownAgentId;
      }
      const page = await this.repo.listItems(workspaceId, { type, status, scope, agentId, cursor, limit, viewerPrincipalId: viewerOf(req) });
      res.status(200).json(ApiResponse.success(page, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge list failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list knowledge', req.path, requestId));
    }
  }

  // Per-type counts for the left-rail tree. Defaults to active items.
  async countKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const status = typeof req.query.status === 'string' ? (req.query.status as KnowledgeStatus) : 'active';
      if (!KNOWLEDGE_STATUSES.includes(status)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `status`', req.path,
          [{ field: 'status', message: `status must be one of: ${KNOWLEDGE_STATUSES.join(', ')}`, code: 'INVALID_VALUE', value: status }],
          requestId));
        return;
      }
      const counts = await this.repo.countByType(workspaceId, status);
      res.status(200).json(ApiResponse.success({ counts }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge count failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to count knowledge', req.path, requestId));
    }
  }

  // Review queue — promotions for the workspace (default: pending), each joined
  // with its source learning's identity. Member-readable so the whole team sees
  // what's awaiting canon; only owners can resolve (route-gated).
  async listPromotions(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const status = typeof req.query.status === 'string' ? (req.query.status as PromotionStatus) : 'pending';
      if (!PROMOTION_STATUSES.includes(status)) {
        res.status(422).json(ApiResponse.validationProblem('Invalid `status`', req.path,
          [{ field: 'status', message: `status must be one of: ${PROMOTION_STATUSES.join(', ')}`, code: 'INVALID_VALUE', value: status }],
          requestId));
        return;
      }
      const promotions = await this.repo.listPromotions(workspaceId, { status, limit: PROMOTIONS_MAX });
      res.status(200).json(ApiResponse.success({ promotions }, requestId));
    } catch (error: any) {
      this.logger.error('Promotion list failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list promotions', req.path, requestId));
    }
  }

  async writeKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const body = req.body ?? {};
      const errors: any[] = [];
      if (!WRITE_TYPES.includes(body.type)) {
        errors.push({ field: 'type', message: `type must be one of: ${WRITE_TYPES.join(', ')}`, code: 'INVALID_VALUE', value: body.type });
      }
      if (typeof body.body !== 'string' || !body.body.trim()) {
        errors.push({ field: 'body', message: 'body is required (non-empty string)', code: 'REQUIRED' });
      }
      // Validate scope against the enum (parity with the list/search paths) — an unknown scope
      // string would otherwise reach the DB write. Absent → the use case defaults to 'workspace'.
      if (body.scope !== undefined && !KNOWLEDGE_SCOPES.includes(body.scope)) {
        errors.push({ field: 'scope', message: `scope must be one of: ${KNOWLEDGE_SCOPES.join(', ')}`, code: 'INVALID_VALUE', value: body.scope });
      }
      if (errors.length) {
        res.status(422).json(ApiResponse.validationProblem('Invalid knowledge payload', req.path, errors, requestId));
        return;
      }
      // ROOT-3a — an agent principal may NOT write team-shared canon (scope workspace/fleet); that's
      // the high-trust "team knowledge" surface, reserved for humans + the Oracle (chief-of-staff
      // curation). A generic agent is confined to its own private (scope 'agent') memory. Even when
      // admitted, the row's trust derives from the author being an agent (self_unverified/0.4 — set
      // in the repo), so trust is still earned via promotion, never asserted here.
      const isAgent = req.principal?.type === 'agent';
      if (isAgent && (body.scope === 'workspace' || body.scope === 'fleet') && !isOraclePrincipal(req.principal)) {
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(
          'An agent may only write its own private memory; writing team-shared knowledge requires the Oracle.',
          req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
        return;
      }
      // ROOT-3a — for an AGENT-scope write by an agent principal, bind agentId to
      // the caller server-side so a memory can't be forged as a peer; an explicit
      // different id is 403'd (unless Oracle). Non-agent scopes (workspace/fleet)
      // keep agentId only as an optional authorship trace and aren't bound.
      let agentId = body.agentId;
      if (body.scope === 'agent' && req.principal?.type === 'agent') {
        const ownAgentId = req.principal.agentId;
        if (agentId && agentId !== ownAgentId && !isOraclePrincipal(req.principal)) {
          res.setHeader('Content-Type', 'application/problem+json');
          res.status(403).json(ApiResponse.forbiddenProblem(
            'An agent may only write its own private memory; attributing to another agent requires the Oracle.',
            req.path, requestId, IDENTITY_ERROR_CODES.AGENT_FORBIDDEN));
          return;
        }
        if (!isOraclePrincipal(req.principal)) agentId = ownAgentId;
      }
      const item = await this.write.execute(workspaceId, principalId, {
        type: body.type, body: body.body, title: body.title,
        tags: body.tags, scope: body.scope, agentId,
        // ROOT-3a — author nature drives the repo-derived provenance/trust (agent ⇒ self_unverified/0.4).
        authorIsAgent: isAgent,
        // next-UX P2 (goal spine) — advisory goal correlation (see WriteKnowledgeInput.goalId).
        // The MCP path injects it worker-side (context-stamped); a direct caller's value carries
        // the same trust posture as agentId-for-humans (mis-attribution only, never authz).
        goalId: typeof body.goalId === 'string' && body.goalId ? body.goalId : undefined
      });
      res.status(201).json(ApiResponse.success({ item }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge write failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to write knowledge', req.path, requestId));
    }
  }

  // Read & UUID-validate `:itemId`. On a non-uuid, sends a 422 and returns null
  // so the caller short-circuits before the value reaches a `uuid` WHERE clause.
  private readItemId(req: AuthzRequest, res: Response, requestId: string): string | null {
    const id = req.params.itemId;
    if (!id || !UUID_RE.test(id)) {
      res.status(422).json(ApiResponse.validationProblem('Invalid knowledge item id', req.path,
        [{ field: 'itemId', message: 'must be a uuid', code: 'INVALID_VALUE', value: id }], requestId));
      return null;
    }
    return id;
  }

  async getKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = this.readItemId(req, res, requestId);
      if (id === null) return;
      // workspaceContext middleware guarantees req.ctx.workspaceId is set. S8 — the detail read is
      // an exposure path, so the viewer rides along (a scoped row 404s for a non-recipient).
      const item = await this.repo.findItem(req.ctx!.workspaceId, id, { principalId: viewerOf(req) });
      if (!item) {
        res.status(404).json(ApiResponse.notFoundProblem('KnowledgeItem', id, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ item }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge get failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to get knowledge', req.path, requestId));
    }
  }

  // Partial update — body/title/tags only. type + scope IMMUTABLE (promotion
  // is the only path to `type='standard'`). Used by Phase 2 kb_add_gotcha:
  // agent reads via GET, appends a Gotchas section to body, sends PATCH.
  async updateKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = this.readItemId(req, res, requestId);
      if (id === null) return;
      const body = req.body ?? {};
      // Reject attempts to flip the immutable fields — surface clearly rather
      // than silently dropping (which would mask client bugs).
      if ('type' in body || 'scope' in body) {
        res.status(422).json(ApiResponse.validationProblem(
          'type and scope are immutable; promote to flip type→standard',
          req.path,
          [{ field: 'type/scope', message: 'immutable on update', code: 'IMMUTABLE' }],
          requestId
        ));
        return;
      }
      const patch: { title?: string | null; body?: string; tags?: string[] } = {};
      if (typeof body.title === 'string') patch.title = body.title.trim() || null;
      else if (body.title === null) patch.title = null;
      if (typeof body.body === 'string') {
        if (!body.body.trim()) {
          res.status(422).json(ApiResponse.validationProblem('body cannot be empty', req.path,
            [{ field: 'body', message: 'non-empty string required', code: 'INVALID_VALUE' }], requestId));
          return;
        }
        patch.body = body.body.trim();
      }
      if (Array.isArray(body.tags)) patch.tags = body.tags.filter((t: unknown) => typeof t === 'string').slice(0, 20);

      if (Object.keys(patch).length === 0) {
        res.status(422).json(ApiResponse.validationProblem(
          'PATCH needs at least one of: title, body, tags',
          req.path,
          [{ field: 'body', message: 'no-op update', code: 'NO_OP' }],
          requestId
        ));
        return;
      }

      // F12-write-hygiene §c — route through the use case so a body/title change RE-EMBEDS the row
      // (repo.updateItem alone leaves the vector stale, computed from the pre-edit body).
      const item = await this.write.update(req.ctx!.workspaceId, id, patch);
      if (!item) {
        res.status(404).json(ApiResponse.notFoundProblem('KnowledgeItem', id, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ item }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge update failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to update knowledge', req.path, requestId));
    }
  }

  async retireKnowledge(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const id = this.readItemId(req, res, requestId);
      if (id === null) return;
      // workspaceContext middleware guarantees req.ctx.workspaceId; pass it for
      // defense-in-depth so retire can never cross tenants on an RLS misfire.
      const ok = await this.repo.retireItem(req.ctx!.workspaceId, id);
      if (!ok) {
        res.status(404).json(ApiResponse.notFoundProblem('KnowledgeItem', id, req.path, requestId));
        return;
      }
      res.status(200).json(ApiResponse.success({ retired: true }, requestId));
    } catch (error: any) {
      this.logger.error('Knowledge retire failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to retire knowledge', req.path, requestId));
    }
  }

  async proposePromotion(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principalId = req.principal?.id;
      if (!workspaceId || !principalId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const { learningId, rationale } = req.body ?? {};
      const errors: any[] = [];
      if (typeof learningId !== 'string') errors.push({ field: 'learningId', message: 'learningId required', code: 'REQUIRED' });
      if (typeof rationale !== 'string' || !rationale.trim()) errors.push({ field: 'rationale', message: 'rationale required', code: 'REQUIRED' });
      if (errors.length) {
        res.status(422).json(ApiResponse.validationProblem('Invalid promotion payload', req.path, errors, requestId));
        return;
      }
      const promotion = await this.promote.propose(workspaceId, principalId, { learningId, rationale });
      res.status(201).json(ApiResponse.success({ promotion }, requestId));
    } catch (error: any) {
      const msg = error.message || 'failed';
      if (msg.includes('not found') || msg.includes('not promotable') || msg.includes('cross-tenant')) {
        res.status(422).json(ApiResponse.validationProblem(msg, req.path, [], requestId));
        return;
      }
      this.logger.error('Promotion propose failed', { error: msg, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to propose promotion', req.path, requestId));
    }
  }

  async resolvePromotion(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      const principal = req.principal;
      if (!workspaceId || !principal) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      const decision = req.params.decision === 'approve' ? 'approve' : req.params.decision === 'deny' ? 'deny' : null;
      if (!decision) {
        res.status(422).json(ApiResponse.validationProblem('decision must be approve|deny', req.path,
          [{ field: 'decision', message: 'approve|deny', code: 'INVALID_VALUE', value: req.params.decision }], requestId));
        return;
      }
      // IDENTITY-UNIFICATION.md §4 Phase D — the use case calls can(principal,
      // 'knowledge.promote', ctx) internally. Humans need the owner role
      // (PRIMITIVES['knowledge.promote'].minRole); agents need
      // 'knowledge.promote' in their capability set (Nomik does, generic
      // agents don't).
      const result = await this.promote.resolve(workspaceId, principal, { promotionId: req.params.promotionId, decision });
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      if (error instanceof CapabilityDeniedError) {
        // Phase D — primitive-level denial. The error carries the precise
        // code (CAPABILITY_MISSING for grantable primitives; HUMAN_ONLY_PRIMITIVE
        // for D4/D16 humanOnly floors). MCP dispatcher tags Oracle's tool
        // result `[<code>] ...` accordingly.
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(403).json(ApiResponse.forbiddenProblem(msg, req.path, requestId, error.code));
        return;
      }
      if (msg.includes('not found') || msg.includes('already resolved')) {
        res.status(409).json(ApiResponse.problemDetails('promotion-state', 'Promotion State', 409, msg, req.path, { requestId }));
        return;
      }
      this.logger.error('Promotion resolve failed', { error: msg, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to resolve promotion', req.path, requestId));
    }
  }
}
