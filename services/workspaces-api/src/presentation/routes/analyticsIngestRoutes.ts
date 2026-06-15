// 🔴 PRESENTATION LAYER — TOOL-ECONOMICS Phase 1 — analytics turn-detail ingest route.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.8 (HTTP transport architecture) + §0.9 (payload).
//
// Single endpoint: POST /v1/workspaces/:id/agents/:agentId/analytics/turn-detail
//
// Worker (agent-runtime/agent-worker) batches per-turn tool + llm-call events in memory,
// fire-and-forget POSTs the batch at turn_result. workspaces-api validates + writes both
// tables in one transaction. Cost emission stays on NATS (cost.recorded path unchanged).
//
// Why HTTP instead of NATS for analytics specifically:
//   - Zero load on the messaging fabric that chat + control flow through (operator priority
//     2026-05-31: "never ever add latency to the user UX").
//   - Worker already has the auth credential (`Authorization: Bearer ${getAgentToken()}`) +
//     URL plumbing (`WORKSPACES_API_URL`) used today for persona reload — zero new auth code.
//   - Bytes-only ingest with bounded payload size + bounded array lengths + Zod validation
//     prevents runaway-worker DoS at the controller boundary.
//
// 7-layer middleware chain (mirrors the existing persona route at agentRuntimeRoutes.ts:46):
//   1. authMiddleware              — validate Bearer JWT → set req.principal
//   2. requireRole('member')       — principal ∈ workspace :id (cross-tenant block)
//   3. requireWorkspaceActive      — workspace not archived
//   4. workspaceContext            — bind app.current_workspace GUC for RLS
//   5. rateLimit(by: 'principal')  — 100 req/min per agent JWT (runaway-worker block)
//   6. requireAgent                — human principals get 403 AGENT_ONLY
//   7. assertSelf                  — principal.id === params.agentId or 403 PRINCIPAL_MISMATCH
//
// Body: TurnDetailIngestSchema (Zod). Bounded — max 50 tool events + max 30 llm-call events
// + per-row byte limits + max 256-char error messages. Anything outside bounds → 400.
//
// Returns: 202 Accepted + { data: { tools: BatchInsertResult, llmCalls: BatchInsertResult } }
//   - Retry of an already-ingested batch silently dedupes (every row's event_id UNIQUE).
//
// Errors mapped to the platform's structured envelope ({type, title, detail, status, code}).

import { Router, type RequestHandler } from 'express';
import { ApiResponse, Database, requireRole, requireWorkspaceActive, workspaceContext, rateLimit } from '@nomik/platform';
import { TurnDetailIngestSchema } from '@nomik/platform/events';
import { ZodError } from 'zod';
import { appEnv } from '../../infrastructure/config/environment';
import { requireAgent, assertSelf } from '../middleware/analyticsIngestGuards';
import type { IngestTurnDetailUseCase } from '../../application/usecases/IngestTurnDetailUseCase';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAnalyticsIngestRoutes(
  authMiddleware: RequestHandler,
  db: Database,
  ingestUseCase: IngestTurnDetailUseCase,
): Router {
  const router = Router({ mergeParams: true });

  const member = requireRole(db, 'member', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  const limiter = rateLimit({
    by: 'principal',
    max: appEnv.analyticsIngestRatePerMin,
    windowMs: 60_000,
    id: 'analytics-ingest',
  });

  router.post(
    '/workspaces/:id/agents/:agentId/analytics/turn-detail',
    authMiddleware,
    member,
    active,
    scoped,
    limiter,
    requireAgent(),
    assertSelf({ agentParam: 'agentId' }),
    async (req, res) => {
      const workspaceId = String(req.params.id || '');
      const agentId = String(req.params.agentId || '');
      // Belt-and-braces UUID shape check — the middleware chain already verified principal
      // membership but doesn't enforce UUID syntax of the URL params.
      if (!UUID_RE.test(workspaceId) || !UUID_RE.test(agentId)) {
        res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'workspaceId and agentId must be UUIDs', req.path, { code: 'INVALID_URL_PARAMS' }));
        return;
      }

      let payload;
      try {
        payload = TurnDetailIngestSchema.parse(req.body);
      } catch (err) {
        if (err instanceof ZodError) {
          res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'TurnDetailIngest payload failed validation', req.path, {
            code: 'INVALID_PAYLOAD',
            errors: err.errors.map((e) => ({ field: e.path.join('.'), message: e.message })),
          }));
          return;
        }
        throw err;
      }

      try {
        const result = await ingestUseCase.execute(workspaceId, agentId, payload);
        res.status(202).json(ApiResponse.success(result));
      } catch (err) {
        res.status(500).json(ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, `analytics turn-detail ingest failed: ${err instanceof Error ? err.message : String(err)}`, req.path, { code: 'INGEST_FAILED' }));
      }
    },
  );

  return router;
}
