// 🟢 DOMAIN LAYER — recipes persistence contract (W9 repo-interface extraction).
//
// `PostgresRecipeRepository` (infrastructure) implements it; consumers
// (RecipesController) type their dependency as THIS interface. Flat module — the
// interface sits next to the impl. Pure TS — no pg/express.

import type { RecipeRow, RecipeListOpts } from './types';

export interface RecipeRepository {
  list(opts?: RecipeListOpts): Promise<RecipeRow[]>;
  getById(id: string): Promise<RecipeRow | null>;
  getBySlug(slug: string): Promise<RecipeRow | null>;
  /** Distinct active connector kinds for the current workspace context. */
  activeConnectorKinds(): Promise<string[]>;
  distinctCategories(): Promise<string[]>;
}
