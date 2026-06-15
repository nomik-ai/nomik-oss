// 🔴 PRESENTATION — templates module.
//
// REST surface for the squad + agent template catalog. Mirrors the
// connectors-module controller pattern: thin handlers, validation via zod,
// problem+json error bodies, ResponseBuilder envelopes for success.
//
// All routes assume workspaceContext is bound to app.current_workspace by
// the router middleware — the repo's RLS reads from that setting.

import type { Request, Response } from 'express';
import { ApiResponse } from '@nomik/platform';
import {
  TEMPLATE_KINDS,
  TemplateInsertSchema,
  TemplateUpdateSchema,
  type TemplateKind,
} from './types';
import type { TemplateRepository } from './TemplateRepository';

export class TemplatesController {
  constructor(private readonly repo: TemplateRepository) {}

  async list(req: Request, res: Response): Promise<void> {
    const kindParam = req.query.kind as string | undefined;
    const availableOnlyParam = req.query.available as string | undefined;

    if (kindParam && !TEMPLATE_KINDS.includes(kindParam as TemplateKind)) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, `kind must be one of: ${TEMPLATE_KINDS.join(', ')}`, req.path));
      return;
    }

    const templates = await this.repo.list({
      kind: kindParam as TemplateKind | undefined,
      availableOnly: availableOnlyParam === 'true',
    });

    res.json(ApiResponse.success({ templates }));
  }

  async getOne(req: Request, res: Response): Promise<void> {
    const id = req.params.id;
    if (!id) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'id required', req.path));
      return;
    }
    const template = await this.repo.getById(id);
    if (!template) {
      res.status(404).json(ApiResponse.problemDetails('template-not-found', 'Not Found', 404, `template ${id} not found`, req.path));
      return;
    }
    res.json(ApiResponse.success({ template }));
  }

  async create(req: Request, res: Response): Promise<void> {
    const workspaceId = (req as { workspaceId?: string }).workspaceId;
    if (!workspaceId) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'workspace context required', req.path));
      return;
    }
    const parsed = TemplateInsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, parsed.error.message, req.path));
      return;
    }
    const template = await this.repo.create(workspaceId, parsed.data);
    res.status(201).json(ApiResponse.success({ template }));
  }

  async update(req: Request, res: Response): Promise<void> {
    const id = req.params.id;
    if (!id) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'id required', req.path));
      return;
    }
    const existing = await this.repo.getById(id);
    if (!existing) {
      res.status(404).json(ApiResponse.problemDetails('template-not-found', 'Not Found', 404, `template ${id} not found`, req.path));
      return;
    }
    if (existing.workspaceId === null) {
      // System templates are seeded via migrations; mutation goes through code,
      // not the API. RLS already blocks the write but we surface a clean 403.
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'system templates are immutable from the API', req.path));
      return;
    }
    const parsed = TemplateUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.problemDetails('validation-failed', 'Validation Failed', 422, parsed.error.message, req.path));
      return;
    }
    const template = await this.repo.update(id, parsed.data);
    res.json(ApiResponse.success({ template }));
  }

  async delete(req: Request, res: Response): Promise<void> {
    const id = req.params.id;
    if (!id) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'id required', req.path));
      return;
    }
    const existing = await this.repo.getById(id);
    if (!existing) {
      res.status(404).json(ApiResponse.problemDetails('template-not-found', 'Not Found', 404, `template ${id} not found`, req.path));
      return;
    }
    if (existing.workspaceId === null) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'system templates are immutable from the API', req.path));
      return;
    }
    await this.repo.delete(id);
    res.status(204).end();
  }
}
