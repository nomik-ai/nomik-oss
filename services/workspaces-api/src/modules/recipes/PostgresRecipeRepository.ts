// 🟡 INFRASTRUCTURE — workspace.recipes persistence.
//
// Reads go through the workspaceContext-bound pool (RLS). System recipes
// (workspace_id IS NULL) are visible via the SELECT-policy carve-out. The
// catalog is read-only from the API — system rows are seeded out-of-process
// (see seed.ts / seed-recipes.ts), never mutated through a route.

import type { Database } from '@nomik/platform';
import type { RecipeRow, RecipeListOpts } from './types';
import type { RecipeRepository } from './RecipeRepository';

const SELECT_COLS = `
  id,
  workspace_id      AS "workspaceId",
  ordinal,
  slug,
  name,
  category,
  paid_hook         AS "paidHook",
  flow,
  who_for           AS "whoFor",
  pain,
  agents_do         AS "agentsDo",
  value,
  proof,
  what_youll_see    AS "whatYoullSee",
  tools_raw         AS "toolsRaw",
  setup,
  autonomy,
  connector_kinds   AS "connectorKinds",
  capabilities,
  unresolved_tools  AS "unresolvedTools",
  template_id       AS "templateId",
  created_at        AS "createdAt",
  updated_at        AS "updatedAt"
`;

const DEFAULT_LIMIT = 40;
const MAX_LIMIT = 100;

export class PostgresRecipeRepository implements RecipeRepository {
  constructor(private readonly db: Database) {}

  async list(opts: RecipeListOpts = {}): Promise<RecipeRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let rankExpr = '';

    const search = opts.search?.trim();
    if (search) {
      // tsvector match (stemmed) OR a name/category ILIKE for short partial tokens.
      values.push(search);
      const q = `$${values.length}`;
      values.push(`%${search}%`);
      const like = `$${values.length}`;
      conditions.push(
        `(search_tsv @@ websearch_to_tsquery('english', ${q}) OR name ILIKE ${like} OR category ILIKE ${like})`,
      );
      rankExpr = `ts_rank(search_tsv, websearch_to_tsquery('english', ${q})) DESC,`;
    }
    if (opts.category) {
      values.push(opts.category);
      conditions.push(`category = $${values.length}`);
    }
    if (opts.group) {
      values.push(`${opts.group}%`);
      conditions.push(`category ILIKE $${values.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(1, opts.limit ?? DEFAULT_LIMIT), MAX_LIMIT);
    values.push(limit);
    const limitParam = `$${values.length}`;

    const sql = `
      SELECT ${SELECT_COLS}
      FROM workspace.recipes
      ${where}
      ORDER BY ${rankExpr} paid_hook DESC, ordinal ASC
      LIMIT ${limitParam}
    `;
    const result = await this.db.query<RecipeRow>(sql, values);
    return result.rows;
  }

  async getById(id: string): Promise<RecipeRow | null> {
    const result = await this.db.query<RecipeRow>(
      `SELECT ${SELECT_COLS} FROM workspace.recipes WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async getBySlug(slug: string): Promise<RecipeRow | null> {
    const result = await this.db.query<RecipeRow>(
      `SELECT ${SELECT_COLS} FROM workspace.recipes WHERE slug = $1 ORDER BY workspace_id NULLS FIRST LIMIT 1`,
      [slug],
    );
    return result.rows[0] ?? null;
  }

  /** Distinct active connector kinds for the current workspace context — drives
   *  the runnability overlay. RLS scopes this to app.current_workspace. */
  async activeConnectorKinds(): Promise<string[]> {
    const result = await this.db.query<{ kind: string }>(
      `SELECT DISTINCT kind FROM workspace.connector_binding WHERE status = 'active'`,
    );
    return result.rows.map((r) => r.kind);
  }

  async distinctCategories(): Promise<string[]> {
    const result = await this.db.query<{ category: string }>(
      `SELECT DISTINCT category FROM workspace.recipes WHERE workspace_id IS NULL AND category <> '' ORDER BY category`,
    );
    return result.rows.map((r) => r.category);
  }
}
