// 🔴 PRESENTATION LAYER — workspace-scoped agent-runtime read/write endpoints.
//
// Lightweight router that exposes the data + write surface the in-container agent worker (and the
// console UI / squad-MCP persona_update tool) need:
//   * GET  .../agents/:agentId/persona     — D-PERS-1..3 (boot fetch, no plaintext env)
//   * PATCH .../agents/:agentId/persona    — D-PERS-4 + D-PERS-6/7 (write + audit + NATS emit)
//
// Standalone router (mergeParams) so the parallel session iterating workspaceRoutes.ts doesn't
// collide. Mounted at /v1 in server.ts.

import { Router, type RequestHandler } from 'express';
import { ApiResponse, Database, createLogger, requireRole, requireWorkspaceActive, workspaceContext, currentTraceHeaders, type AuthzRequest } from '@nomik/platform';
import { StringCodec, headers as natsHeaders } from 'nats';

const logger = createLogger({ service: 'workspaces-api-agent-runtime-routes' });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Cross-agent persona authority (F4 / persona-2, D-PERS-7, OWASP ASI06). A specialist agent's
// AGENT_API_TOKEN is a workspace member by construction, so member-gating alone let ANY agent PATCH
// a peer's identity + fire its hot-reload. Only the Oracle may edit a peer. Oracle is read off the
// principal's capability set — the same signal can(principal,…) and the committed knowledge authz
// gate (KnowledgeController.isOraclePrincipal) use; no DB round-trip, no persona-kind drift.
const ORACLE_ONLY_CAPABILITIES = ['member_context.update_model', 'member_context.assemble_starter', 'member_context.nudge'];
function isOracleAgent(principal: AuthzRequest['principal']): boolean {
  if (!principal || principal.type !== 'agent') return false;
  return Array.isArray(principal.capabilities)
    && principal.capabilities.some((c) => ORACLE_ONLY_CAPABILITIES.includes(c));
}

// The persona-edit authority decision as a pure predicate so the rule is unit-lockable
// (test/persona-patch-authz-test.ts — COGNITIVE-PRIMITIVES-AUDIT ROOT-3 third leg). Returns true iff
// `actor` MAY edit `targetAgentId`'s persona: non-agent actors (humans/admin) are already member-gated
// upstream; an AGENT may edit only its OWN persona (callerAgentId === targetAgentId) unless it carries
// an Oracle capability. Mirrors the inline route guard so a direct PATCH with a peer's AGENT_API_TOKEN
// cannot bypass it server-side.
export function agentMayEditPersona(
  actor: AuthzRequest['principal'],
  callerAgentId: string | undefined,
  targetAgentId: string,
): boolean {
  if (!actor || actor.type !== 'agent') return true;
  if (isOracleAgent(actor)) return true;
  return callerAgentId === targetAgentId;
}

// Bounded page size for the persona-history read (next-UX P4 gap 3.2): default 50, hard cap 200 so
// a long-lived agent's append-only change log can't return an unbounded result set; non-numeric /
// missing → the default. Exported as a pure fn so the cap is gate-tested without standing up
// Postgres (test/persona-history-limit-test.ts).
export function clampPersonaHistoryLimit(raw: unknown): number {
  // Missing / empty (`?limit=`) → default. (Number('') is 0, not NaN, so guard it explicitly.)
  if (raw == null || (typeof raw === 'string' && raw.trim() === '')) return 50;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 200) : 50;
}

// Minimal shape of EventsBusPool we depend on — keeps this file decoupled from the connectors
// module's full export surface (Phase E). `getBus` returns null when NATS isn't wired (dev), in
// which case the PATCH still writes + audits; only the hot-reload NATS emit is the no-op.
export interface AgentRuntimeBusPool {
  getBus(workspaceId: string): Promise<{ nc: { publish: (subject: string, data: Uint8Array, opts?: { headers?: unknown }) => void; isClosed?: () => boolean } } | null>;
}

export function createAgentRuntimeRoutes(
  authMiddleware: RequestHandler,
  db: Database,
  busPool?: AgentRuntimeBusPool | null,
): Router {
  const router = Router({ mergeParams: true });
  const sc = StringCodec();

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);

  // GET /v1/workspaces/:id/agents/:agentId/persona — single-agent persona JSONB.
  // Auth: any workspace member (the agent's own AGENT_API_TOKEN is a workspace member by construction).
  // RLS: workspaceContext binds app.current_workspace; the SECURITY DEFINER helper
  //      agent.persona_for_agent (agents-api migration 013, extended by mig 022) cross-checks the
  //      agent's workspace and satisfies the policy locally. Cross-workspace agentId → null → 404.
  //
  // Identity-collapse Phase 2b: the response sets an ETag header carrying the current
  // persona_version. Clients (console UI + squad-MCP persona_update) MUST echo that
  // value via If-Match on the subsequent PATCH so a concurrent edit between read and
  // write is detected (412 Precondition Failed) rather than silently clobbered.
  router.get('/workspaces/:id/agents/:agentId/persona', authMiddleware, member, scoped, async (req, res) => {
    const agentId = String(req.params.agentId || '');
    if (!UUID_RE.test(agentId)) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'agentId must be a UUID', req.path));
      return;
    }
    try {
      const r = await db.query<{ persona: Record<string, unknown> | null }>(
        'SELECT agent.persona_for_agent($1) AS persona',
        [agentId],
      );
      const persona = r.rows[0]?.persona;
      if (persona === undefined || persona === null) {
        res.status(404).json(ApiResponse.problemDetails('persona-not-found', 'Not Found', 404, 'persona not found for agent', req.path));
        return;
      }
      const personaVersion = Number((persona as { persona_version?: number })?.persona_version);
      if (Number.isFinite(personaVersion)) {
        res.setHeader('ETag', `"${personaVersion}"`);
      }
      res.json(ApiResponse.success({ agentId, persona }));
    } catch (err) {
      res.status(500).json(ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, `persona lookup failed: ${err instanceof Error ? err.message : String(err)}`, req.path));
    }
  });

  // GET /v1/workspaces/:id/agents/:agentId/persona/history — next-UX P4 gap 3.2: the persona
  // version history + diff surface. Reads the append-only agent.persona_change_log (mig 015) the
  // PATCH below writes on every edit — newest first, each row carrying op (merge|replace), the
  // patch applied, before/after persona snapshots (each embeds persona_version, so the UI can show
  // the version step + diff), the reason, and the actor. Workspace-scoped by RLS (the table's
  // policy) + an explicit workspace_id predicate (defense-in-depth, mirrors agents-api's
  // countAgents) — a cross-workspace agentId yields an empty list. Read-only, member-gated.
  router.get('/workspaces/:id/agents/:agentId/persona/history', authMiddleware, member, scoped, async (req, res) => {
    const wsId = String(req.params.id || '');
    const agentId = String(req.params.agentId || '');
    if (!UUID_RE.test(agentId)) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'agentId must be a UUID', req.path));
      return;
    }
    // Bounded page — default 50, hard cap 200 so a long-lived agent can't return an unbounded log.
    const limit = clampPersonaHistoryLimit(req.query.limit);
    try {
      const r = await db.query<{
        id: string; actor_kind: string; actor_id: string; op: string;
        patch: Record<string, unknown> | null; before: Record<string, unknown> | null;
        after: Record<string, unknown> | null; reason: string | null; created_at: string;
      }>(
        `SELECT id, actor_kind, actor_id, op, patch, before, after, reason, created_at
           FROM agent.persona_change_log
          WHERE agent_id = $1 AND workspace_id = $2
          ORDER BY created_at DESC
          LIMIT $3`,
        [agentId, wsId, limit],
      );
      res.json(ApiResponse.success({ agentId, entries: r.rows }));
    } catch (err) {
      res.status(500).json(ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, `persona history lookup failed: ${err instanceof Error ? err.message : String(err)}`, req.path));
    }
  });

  // PATCH /v1/workspaces/:id/agents/:agentId/persona — D-PERS-4 (hot-reload write) + D-PERS-6/7
  // (conversational + UI edit). Body: { patch: JSONB, replace?: boolean, reason?: string }.
  // Auth: workspace member (both human operators via console + agents via AGENT_API_TOKEN qualify).
  // - Calls agent.set_persona_for_agent(id, patch, replace) — same SECURITY DEFINER posture as the
  //   read helpers; merge by default, full replace when replace=true.
  // - Records a row in agent.persona_change_log (actor_kind / actor_id from req.user, before/after
  //   snapshot via the helper's RETURNING, plus the reason). Audit is workspace-scoped via RLS.
  // - Emits `t.<wsId>.agents.persona.updated.<agentId>` (core NATS, via the workspace bus) so the
  //   worker subscribes + re-fetches + re-renders the system prompt live (no recreate). Soft-fail
  //   on NATS-down (dev): write + audit succeed, hot-reload no-ops.
  router.patch('/workspaces/:id/agents/:agentId/persona', authMiddleware, member, scoped, active, async (req, res) => {
    const wsId = String(req.params.id || '');
    const agentId = String(req.params.agentId || '');
    if (!UUID_RE.test(agentId)) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'agentId must be a UUID', req.path));
      return;
    }
    // Cross-agent persona edits are Oracle-only (see isOracleAgent). An AGENT actor may edit only its
    // OWN persona unless it is the Oracle; human operators keep member-gated access. The MCP
    // persona_update tool checks the same rule client-side — this makes the SERVER authoritative so a
    // direct PATCH with a peer's AGENT_API_TOKEN can't bypass it (the cross-agent-hijack vector).
    const actor = (req as AuthzRequest).principal;
    if (!agentMayEditPersona(actor, (req as AuthzRequest).agent?.agentId, agentId)) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'An agent may only edit its own persona; cross-agent edits require the Oracle.', req.path));
      return;
    }
    // Identity-collapse Phase 2b: body now optionally carries identityText (operator's
    // editable identity text, stored in the agents.identity_text column — separate from
    // the persona JSONB). One of `patch` or `identityText` MUST be present.
    const body = (req.body ?? {}) as {
      patch?: Record<string, unknown>;
      replace?: boolean;
      reason?: string;
      identityText?: string | null;
    };
    const hasPatch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch);
    const hasIdentityText = Object.prototype.hasOwnProperty.call(body, 'identityText');
    if (!hasPatch && !hasIdentityText) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'body.patch (JSON object) or body.identityText (string|null) is required', req.path));
      return;
    }
    if (hasIdentityText && body.identityText !== null && typeof body.identityText !== 'string') {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'body.identityText must be a string or null', req.path));
      return;
    }
    const replace = body.replace === true;
    const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : null;
    // If-Match: standard HTTP optimistic-concurrency header. Strong validator format
    // ("123") or weak (W/"123") accepted; we strip both. Caller opts in by sending the
    // ETag they got from the GET; absence = no version check (legacy).
    const ifMatchRaw = req.header('if-match');
    const ifMatch = typeof ifMatchRaw === 'string' ? ifMatchRaw.trim().replace(/^W\//, '').replace(/^"|"$/g, '') : null;
    const expectedVersion = ifMatch && /^\d+$/.test(ifMatch) ? Number(ifMatch) : null;

    // Snapshot "before" so the audit row is self-contained — useful for diff'ing UI-edit vs
    // conversational drift without joining to other tables.
    let before: Record<string, unknown> | null = null;
    try {
      const r0 = await db.query<{ persona: Record<string, unknown> | null }>(
        'SELECT agent.persona_for_agent($1) AS persona', [agentId],
      );
      before = r0.rows[0]?.persona ?? null;
    } catch { /* snapshot is best-effort */ }
    if (before === null) {
      res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Not Found', 404, 'agent not found in this workspace', req.path));
      return;
    }

    let after: Record<string, unknown> | null = null;
    try {
      // mig 023 signature: (agentId, patch, replace, identityText, setIdentityText, expectedVersion)
      // patch defaults to {} when only identityText is being updated — the SECDEF treats COALESCE
      // patch as no-op merge.
      const r1 = await db.query<{ persona: Record<string, unknown> | null }>(
        'SELECT agent.set_persona_for_agent($1, $2::jsonb, $3, $4, $5, $6) AS persona',
        [
          agentId,
          JSON.stringify(hasPatch ? body.patch : {}),
          replace,
          hasIdentityText ? (body.identityText ?? null) : null,
          hasIdentityText,
          expectedVersion,
        ],
      );
      after = r1.rows[0]?.persona ?? null;
    } catch (err: unknown) {
      // 40001 (serialization_failure) is mig 023's "version mismatch" signal.
      const errcode = (err as { code?: string } | null)?.code;
      if (errcode === '40001') {
        res.status(412).json(ApiResponse.problemDetails('precondition-failed', 'Precondition Failed', 412, 'persona_version mismatch — another writer updated this persona since your GET. Re-fetch and retry.', req.path));
        return;
      }
      res.status(500).json(ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, `persona write failed: ${err instanceof Error ? err.message : String(err)}`, req.path));
      return;
    }
    if (after === null) {
      res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Not Found', 404, 'agent not found', req.path));
      return;
    }

    // Append audit row. Best-effort: a failure here does NOT fail the operation (write+emit already
    // happened); the operator/owner sees the row missing in the persona_change_log surface.
    // Actor identity comes from req.principal (set by requireRole — works for both humans and the
    // agent's own AGENT_API_TOKEN per IDENTITY-UNIFICATION.md §3.1).
    try {
      const principal = (req as AuthzRequest).principal;
      const actorId = principal?.id ?? agentId;
      const actorKind = principal?.type === 'agent' ? 'agent' : 'principal';
      await db.query(
        `INSERT INTO agent.persona_change_log (workspace_id, agent_id, actor_kind, actor_id, op, patch, before, after, reason)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)`,
        [wsId, agentId, actorKind, actorId, replace ? 'replace' : 'merge', JSON.stringify(body.patch), JSON.stringify(before), JSON.stringify(after), reason],
      );
    } catch (err) {
      // Non-blocking: the persona write + hot-reload already committed. But this is an accountability
      // row (who changed an agent's persona, with before/after) — log the drop so it isn't silent
      // (DEEP-AUDIT-2026-06-15 §1.5). The operator/owner just sees the row missing in the history.
      logger.warn('persona PATCH: persona_change_log insert failed', {
        workspaceId: wsId, agentId, err: err instanceof Error ? err.message : String(err),
      });
    }

    // Emit hot-reload signal — fire-and-forget. The worker re-fetches + re-renders on receipt.
    if (busPool) {
      try {
        const bus = await busPool.getBus(wsId);
        if (bus?.nc && !bus.nc.isClosed?.()) {
          const subject = `t.${wsId}.agents.persona.updated.${agentId}`;
          bus.nc.publish(subject, sc.encode(JSON.stringify({ agentId, ts: new Date().toISOString() })), { headers: currentTraceHeaders(natsHeaders()) });
        }
      } catch { /* hot-reload is best-effort; next session boot picks up the change anyway */ }
    }

    // ETag carries the post-write persona_version so the client's next PATCH can If-Match again.
    const newVersion = Number((after as { persona_version?: number })?.persona_version);
    if (Number.isFinite(newVersion)) {
      res.setHeader('ETag', `"${newVersion}"`);
    }
    res.json(ApiResponse.success({ agentId, persona: after, hotReload: !!busPool }));
  });

  return router;
}
