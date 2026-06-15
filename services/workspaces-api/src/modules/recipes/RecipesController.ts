// 🔴 PRESENTATION — recipes module.
//
// Read-only REST surface for the recipe catalog the topbar "Recipe" menu
// searches. Mirrors the templates controller: thin handlers, ApiResponse
// envelopes, problem+json errors. Every list/get is decorated with the
// per-workspace runnability overlay (joins the workspace's active connectors).
//
// Routes assume workspaceContext is bound (RLS reads from app.current_workspace).

import type { Request, Response } from 'express';
import { ApiResponse } from '@nomik/platform';
import type { RecipeRepository } from './RecipeRepository';
import { decorateRunnable } from './runnability';

export class RecipesController {
  constructor(private readonly repo: RecipeRepository) {}

  async list(req: Request, res: Response): Promise<void> {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const group = typeof req.query.group === 'string' ? req.query.group : undefined;
    const limitRaw = typeof req.query.limit === 'string' ? Number.parseInt(req.query.limit, 10) : undefined;
    const limit = Number.isFinite(limitRaw) ? limitRaw : undefined;

    const [rows, activeKinds] = await Promise.all([
      this.repo.list({ search, category, group, limit }),
      this.repo.activeConnectorKinds(),
    ]);
    const recipes = decorateRunnable(rows, new Set(activeKinds));
    res.json(ApiResponse.success({ recipes }));
  }

  async getOne(req: Request, res: Response): Promise<void> {
    const idOrSlug = req.params.idOrSlug;
    if (!idOrSlug) {
      res.status(400).json(ApiResponse.problemDetails('bad-request', 'Bad Request', 400, 'id or slug required', req.path));
      return;
    }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const row = isUuid ? await this.repo.getById(idOrSlug) : await this.repo.getBySlug(idOrSlug);
    if (!row) {
      res.status(404).json(ApiResponse.problemDetails('recipe-not-found', 'Not Found', 404, `recipe ${idOrSlug} not found`, req.path));
      return;
    }
    const activeKinds = await this.repo.activeConnectorKinds();
    const [recipe] = decorateRunnable([row], new Set(activeKinds));
    res.json(ApiResponse.success({ recipe }));
  }

  async categories(_req: Request, res: Response): Promise<void> {
    const categories = await this.repo.distinctCategories();
    res.json(ApiResponse.success({ categories }));
  }
}
