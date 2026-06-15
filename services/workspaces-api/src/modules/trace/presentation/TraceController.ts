// 🔴 PRESENTATION — INTERACTION-TRACE Phase 2 — the debug read surface.
//
// Two endpoints, both workspace-scoped (RLS bound by workspaceContext middleware; the
// controller never carries a workspace id from the query string):
//
//   GET /api/trace/resolve?key=<runId|traceId|messageId|threadId>
//        → { key, traceId, matchedAs } | 404. The "paste anything from the chat" entry point.
//
//   GET /api/trace/:traceId
//        → the full InteractionTrace DAG (turns + actions + edges + per-turn anomaly flags).
//        Pass ?key=<anything> instead of a known traceId and we resolve it first (one hop),
//        so a caller with only a runId/messageId gets the whole saga in a single request.
//
// Member-gated: the trace of one's own workspace is a workspace fact, not an admin secret —
// same posture as GET /api/usage. There is NO body capture here (tool args / reply text live
// in the activity stream, enriched later); this surface is metrics + structure only.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest } from '@nomik/platform';
import type { Logger } from 'winston';
import type { TraceRepository } from '../domain/types';

export class TraceController {
  constructor(
    private readonly repo: TraceRepository,
    private readonly logger: Logger,
  ) {}

  // GET /api/trace/resolve?key=...
  async resolve(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    const key = String((req.query?.key ?? '')).trim();
    if (!key) {
      res.status(422).json(
        ApiResponse.validationProblem(
          'Missing `key`',
          req.path,
          [{ field: 'key', message: 'key is required (a runId, traceId, messageId, or threadId)', code: 'REQUIRED', value: '' }],
          requestId,
        ),
      );
      return;
    }
    try {
      const result = await this.repo.resolve(workspaceId, key);
      if (!result) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, `No interaction found for key "${key}"`, req.path, { code: 'TRACE_NOT_FOUND' }),
        );
        return;
      }
      res.status(200).json(ApiResponse.success(result, requestId));
    } catch (err) {
      this.logger.error?.('trace resolve failed', { workspaceId, error: err instanceof Error ? err.message : String(err) });
      res.status(500).json(
        ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, 'trace resolve failed', req.path, { code: 'TRACE_RESOLVE_FAILED' }),
      );
    }
  }

  // GET /api/trace/:traceId   (or  /api/trace/_/by-key?key=...  via the ?key= shortcut)
  async getTrace(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
      return;
    }
    try {
      // Accept either a known traceId in the path or a free-form ?key= to resolve first.
      let traceId = String((req.params as { traceId?: string }).traceId ?? '').trim();
      const key = String((req.query?.key ?? '')).trim();
      if (key) {
        const resolved = await this.repo.resolve(workspaceId, key);
        if (!resolved) {
          res.status(404).json(
            ApiResponse.problemDetails('not-found', 'Not Found', 404, `No interaction found for key "${key}"`, req.path, { code: 'TRACE_NOT_FOUND' }),
          );
          return;
        }
        traceId = resolved.traceId;
      }
      if (!traceId) {
        res.status(422).json(
          ApiResponse.validationProblem(
            'Missing trace id',
            req.path,
            [{ field: 'traceId', message: 'provide a traceId in the path or ?key= to resolve', code: 'REQUIRED', value: '' }],
            requestId,
          ),
        );
        return;
      }

      const trace = await this.repo.assemble(workspaceId, traceId);
      if (!trace) {
        res.status(404).json(
          ApiResponse.problemDetails('not-found', 'Not Found', 404, `No interaction found for trace "${traceId}"`, req.path, { code: 'TRACE_NOT_FOUND' }),
        );
        return;
      }
      res.status(200).json(ApiResponse.success(trace, requestId));
    } catch (err) {
      this.logger.error?.('trace assemble failed', { workspaceId, error: err instanceof Error ? err.message : String(err) });
      res.status(500).json(
        ApiResponse.problemDetails('internal-server-error', 'Internal Server Error', 500, 'trace assemble failed', req.path, { code: 'TRACE_ASSEMBLE_FAILED' }),
      );
    }
  }
}
