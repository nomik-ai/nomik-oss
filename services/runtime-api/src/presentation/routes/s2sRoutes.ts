// 🔴 PRESENTATION LAYER — service-to-service routes (WS11 §2.3).
//
// Internal routes that one named peer service (agents-api) calls into
// runtime-api with a service-audience JWT. NOT for human callers — the
// user-facing path stays at `/api/sandbox/sessions` with createAuthMiddleware.
//
// Why a separate mount: the user-facing chain (requireRole → workspaceContext
// → requireWorkspaceActive → requireQuota → callerOwnsWorkspace) is built
// around a `req.user` populated from a verified user JWT. A service token has
// no user; it has a CALLER (`sub=agents-api`). Rather than make every link in
// that chain service-aware (a big refactor), the s2s path is parallel: it
// trusts the caller (agents-api validated workspace membership server-side
// before reaching this point) and uses the `requestedBy` field in the request
// body to populate operator/audit context.
//
// Bound to /api/sandbox/_s2s in server.ts so it's clearly internal-only.

import { Router, Request, Response } from 'express';
import {
  requireServiceAuth,
  ApiResponse,
  createLogger,
  ensureHumanPrincipal,
  type Database,
  type ServiceAuthedRequest,
} from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 's2sRoutes' });
import { operatorContext } from '../../infrastructure/messaging/operatorContext';
import { CreateSessionUseCase } from '../../application/usecases/CreateSession/CreateSessionUseCase';
import { CreateSessionRequest } from '../../application/usecases/CreateSession/CreateSessionRequest';
import { SandboxSessionController } from '../controllers/SandboxSessionController';
import { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';
import { AGENT_WORKSPACE_RESOLVER, AgentWorkspaceUnresolvableError } from '../../config/AgentWorkspaceResolver';

const AGENT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

interface RequestedByBody {
  userId?: string;
  displayName?: string;
  email?: string;
}

export function createS2sRoutes(
  createSessionUseCase: CreateSessionUseCase,
  sessionController: SandboxSessionController,
  messaging: AgentMessagingAppService,
  db: Database,
): Router {
  const router = Router();

  // Every route below requires a valid service token from agents-api.
  router.use(requireServiceAuth('agents-api'));

  // POST /api/sandbox/_s2s/sessions — mirrors the user-facing create endpoint
  // shape so RuntimeApiClient's response parsing is unchanged. The differences:
  //   - No req.user (service-authed); operator identity comes from body.requestedBy.
  //   - No callerOwnsWorkspace check (agents-api already validated membership;
  //     the trust boundary is the s2s caller pin, not a workspace re-lookup).
  router.post('/sessions', async (req: Request, res: Response) => {
    try {
      const requestedBy = (req.body?.requestedBy ?? {}) as RequestedByBody;
      const workspaceId = req.body?.workspaceId;
      const agentId = req.body?.agentId;

      if (!requestedBy.userId || !requestedBy.displayName) {
        res.status(400).json(ApiResponse.problemDetails('invalid-requested-by', 'Bad Request', 400,
          'requestedBy.userId and requestedBy.displayName are required (the originating human for audit)', req.path));
        return;
      }
      if (!workspaceId || typeof workspaceId !== 'string' || !workspaceId.trim()) {
        res.status(400).json(ApiResponse.problemDetails('workspace-required', 'Bad Request', 400, 'workspaceId is required', req.path));
        return;
      }
      if (!agentId || typeof agentId !== 'string' || !agentId.trim()) {
        res.status(400).json(ApiResponse.problemDetails('agent-required', 'Bad Request', 400, 'agentId is required', req.path));
        return;
      }

      // Register the originating human in the messaging gateway so background
      // NATS consumers / KV watchers can classify them — same surface the
      // user-facing route uses for `req.user`. The body carries auth.users.id
      // (`requestedBy.userId`); the gateway cache is keyed by identity.principals.id
      // (the canonical principal_id, same id that flows through message `from`
      // fields). Resolve via ensureHumanPrincipal so the recordHuman key matches
      // what isHuman checks later. Failure here is non-fatal — classification
      // falls back to per-request `recordHuman` from the user-facing path.
      const requestedByPrincipal = await ensureHumanPrincipal(db, requestedBy.userId).catch(() => null);
      if (requestedByPrincipal) {
        messaging.recordHuman(requestedByPrincipal.id, requestedBy.displayName);
      }

      const createRequest: CreateSessionRequest = {
        agentId,
        userId: requestedBy.userId,
        userName: requestedBy.displayName,
        workspaceId,
        // ORACLE-UNIFICATION (2026-06-03 — §5 P4): forward canonical `kind`. agents-api
        // RuntimeApiClient sends 'oracle' for Oracle agents so runtime-api skips the
        // per-workspace LLM-connector requirement + reads NOMIK_ORACLE_ANTHROPIC_KEY from
        // platform env.
        kind: req.body.kind,
        sandboxId: req.body.sandboxId,
        cliType: req.body.cliType,
        autonomous: req.body.autonomous !== false,
        persona: req.body.persona,
        model: req.body.model,
        engine: req.body.engine,
        // next-UX P4 frame 22 (A3c) — external-brain endpoint, resolved by agents-api from the binding
        // (only set for engine='external'). runtime-api injects it as EXTERNAL_AGENT_URL.
        externalAgentEndpoint: req.body.externalAgentEndpoint,
        configuration: req.body.configuration,
      };

      // Run the use case inside an ALS-scoped operator context (so the Gateway
      // sees the originating human) AND a workspace-scoped DB client (so
      // RLS-bound INSERTs see `app.current_workspace`). The user-facing route
      // gets the GUC bind for free via workspaceContext middleware; the s2s
      // route skips that chain because workspaceId comes from the body.
      // operatorContext.principalId is the canonical identity.principals.id —
      // use the resolved principal (falls back to userId if resolution failed,
      // so the use case still has an actor id for audit even when the
      // identity.principals mirror is missing).
      const response = await operatorContext.run(
        {
          principalId: requestedByPrincipal?.id ?? requestedBy.userId,
          principalName: requestedBy.displayName,
          workspaceId,
        },
        () => db.runInWorkspace({ workspaceId }, () => createSessionUseCase.execute(createRequest)),
      );
      const httpResponse = response.toHttpResponse(req.path);
      if (httpResponse.statusCode >= 400) res.type('application/problem+json');
      res.status(httpResponse.statusCode).json(httpResponse.body);
    } catch (err) {
      logger.error('s2s.session.create.failed', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create session via s2s', req.path));
    }
  });

  // DELETE /api/sandbox/_s2s/sessions/:sessionId — terminate by id.
  //
  // ⚠ TODO(unused-today, breaks-if-wired): this route was originally written
  // when `sandbox.sandbox_sessions` had no RLS — the migration 005/006 series
  // (sandbox_isolation + sandbox_rls_force) added FORCEd workspace-scoped
  // policies AFTER. The controller's `findById(sessionId)` now returns null
  // for ANY caller without a bound `app.current_workspace` GUC, so this route
  // would silently 404 today. NO PRODUCTION CALLER (RuntimeApiClient defines
  // `terminateSession` but agents-api never invokes it — only the bulk path
  // below). If you ever wire it up, mirror the bulk-route pattern:
  //   1. Add a `workspace.workspace_for_session(id)` SECURITY DEFINER helper
  //      (mirror of `agent.workspace_for_agent` — agents-api mig 010) OR
  //      require the caller to pass `workspaceId` in the body/header.
  //   2. Wrap the controller call in `db.runInWorkspace({ workspaceId }, …)`.
  // For now: 410 Gone so a future caller fails LOUDLY rather than mysteriously.
  router.delete('/sessions/:sessionId', async (req: Request, res: Response) => {
    res.status(410).json(ApiResponse.problemDetails('route-not-wired', 'Gone', 410,
      's2s DELETE /sessions/:sessionId is not wired (RLS-context binding pending — see route comment). Use DELETE /agents/:agentId/sessions instead.', req.path));
    return;
  });

  // DELETE /api/sandbox/_s2s/agents/:agentId/sessions — terminate every active session for an agent.
  //
  // The agents-api `StopAgentUseCase` calls this so a click on the console's Stop button kills the
  // container regardless of whether `runtime_session_id` was linked (the `agentctl` direct-create
  // path doesn't populate it — which is why Stop appeared to do nothing before).
  //
  // RLS-CONTEXT BIND (the load-bearing bit — fixed 2026-05-26): `sandbox_sessions` is
  // workspace-scoped under FORCEd RLS (mig 005/006). The controller's `findActiveByAgentId`
  // query returns 0 rows without an `app.current_workspace` GUC — which is what happens on
  // s2s routes by default (no `workspaceContext` middleware, since the s2s path doesn't carry
  // user JWTs). Before this fix, /stop → terminateAllForAgent → empty result → 0 containers
  // removed → every subsequent /start leaked another session+container (verified: 5 zombie
  // Oracles for one agentId after 5 stop+start cycles).
  //
  // We resolve workspace from agentId via AGENT_WORKSPACE_RESOLVER (PG-backed,
  // 60s cache) — same source-of-truth the WS auth tightening uses for the
  // upgrade-time cross-tenant guard. Then wrap the controller call in
  // db.runInWorkspace so the RLS policy sees the right workspace.
  // Self-defending: runtime-api owns its RLS scoping; doesn't trust the s2s caller.
  router.delete('/agents/:agentId/sessions', async (req: Request, res: Response) => {
    const agentId = req.params.agentId;
    if (!agentId || !AGENT_ID_RE.test(agentId)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-agent-id', 'Bad Request', 400,
        'agentId is required and must match /^[A-Za-z0-9._-]{1,128}$/', req.path));
      return;
    }
    let workspaceId: string;
    try {
      workspaceId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    } catch (err) {
      if (err instanceof AgentWorkspaceUnresolvableError) {
        // Agent doesn't exist anywhere — idempotent success (nothing to terminate).
        // Matches the empty-list shape the controller would have returned anyway,
        // so the agents-api caller sees `{ terminated: [], count: 0 }` either way.
        res.json(ApiResponse.success({ agentId, terminated: [], count: 0 }));
        return;
      }
      logger.error('s2s.workspace_resolver.failed', {
        op: 'terminateAllForAgent',
        err: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json(ApiResponse.problemDetails('workspace-resolve-failed', 'Internal Server Error', 500,
        'Could not resolve workspace for agent', req.path));
      return;
    }
    await db.runInWorkspace({ workspaceId }, () => sessionController.terminateAllForAgent(req, res));
  });

  // GET /api/sandbox/_s2s/agents/:agentId/runtime-snapshot — return ONLY the
  // `runtime` slice of the AgentProfile (container status + image identity +
  // drift flag). AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — lets agents-api proxy
  // the chip data into console-web without exposing the full profile shape.
  //
  // Same RLS-context bind as the bulk-terminate route: `getAgentProfile` reads
  // `sandbox.sandboxes` (FORCEd RLS) to populate `runtime.image` — without
  // `app.current_workspace` the row lookup returns nothing and the chip silently
  // shows missing image identity. Resolve workspace via the AGENT resolver and
  // wrap the read in db.runInWorkspace so RLS sees the right workspace.
  router.get('/agents/:agentId/runtime-snapshot', async (req: Request, res: Response) => {
    const agentId = req.params.agentId;
    if (!agentId || !AGENT_ID_RE.test(agentId)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-agent-id', 'Bad Request', 400,
        'agentId is required and must match /^[A-Za-z0-9._-]{1,128}$/', req.path));
      return;
    }
    if (!messaging.isReady()) {
      res.status(503).json(ApiResponse.problemDetails('service-unavailable', 'Service Unavailable', 503,
        'Agent messaging transport (NATS) is not connected', req.path));
      return;
    }
    let workspaceId: string;
    try {
      workspaceId = await AGENT_WORKSPACE_RESOLVER.getOrLoad(agentId);
    } catch (err) {
      if (err instanceof AgentWorkspaceUnresolvableError) {
        res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Not Found', 404,
          `agent ${agentId} has no workspace mapping`, req.path));
        return;
      }
      logger.error('s2s.workspace_resolver.failed', {
        op: 'runtimeSnapshot',
        err: err instanceof Error ? err.message : String(err),
      });
      res.status(500).json(ApiResponse.problemDetails('workspace-resolve-failed', 'Internal Server Error', 500,
        'Could not resolve workspace for agent', req.path));
      return;
    }
    try {
      const profile = await db.runInWorkspace({ workspaceId }, () => messaging.getAgentProfile(agentId));
      res.json(ApiResponse.success({ runtime: profile.runtime }));
    } catch (err) {
      logger.error('s2s.runtime_snapshot.failed', { err: err instanceof Error ? err.message : String(err) });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to read runtime snapshot', req.path));
    }
  });

  return router;
}

// Re-export the request type for any handler that wants to read req.servicePrincipal.
export type { ServiceAuthedRequest };
