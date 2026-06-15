// 🔴 PRESENTATION — templates S2S route.
//
// Peer-service surface for agents-api to fetch a template by id when the
// human-facing POST /api/agents is called with a `templateId`. The agents-api
// process needs the template's spec to materialise one or more agents from it,
// and it doesn't have (or want) a user JWT — so we expose a single read
// endpoint pinned to that caller via S2S.
//
// Workspace scoping: there's no req.ctx here (no user middleware), so we bind
// the RLS context from the `?workspaceId=` query param. The templates table's
// SELECT policy admits system rows (workspace_id IS NULL) AND rows matching
// app.current_workspace — so a service caller can read both kinds without
// elevated privileges.
//
// Mounted at /v1 alongside the user-JWT routes (see server.ts).

import { Router, type Request, type Response } from 'express';
import { type Database, requireServiceAuth, ApiResponse } from '@nomik/platform';
import type { TemplateRepository } from './TemplateRepository';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createTemplateS2SRoutes(
  repo: TemplateRepository,
  db: Database,
): Router {
  const router = Router();
  const auth = requireServiceAuth('agents-api');

  router.get('/_s2s/templates/:id', auth, async (req: Request, res: Response) => {
    const id = req.params.id;
    const workspaceId = req.query.workspaceId as string | undefined;
    if (!id || !UUID_RE.test(id)) {
      res.status(422).json(ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, 'id must be a UUID', req.path, { code: 'VALIDATION_FAILED' }));
      return;
    }
    if (!workspaceId || !UUID_RE.test(workspaceId)) {
      res
        .status(422)
        .json(ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, 'workspaceId query param required (UUID)', req.path, { code: 'VALIDATION_FAILED' }));
      return;
    }
    try {
      const template = await db.runInWorkspace({ workspaceId }, () => repo.getById(id));
      if (!template) {
        res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, `template ${id} not found`, req.path, { code: 'NOT_FOUND' }));
        return;
      }
      res.json(ApiResponse.success({ template }));
    } catch (err: any) {
      res
        .status(500)
        .json(ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, err?.message ?? 'failed to load template', req.path, { code: 'INTERNAL_ERROR' }));
    }
  });

  return router;
}
