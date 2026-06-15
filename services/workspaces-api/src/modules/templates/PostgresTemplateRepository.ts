// 🟡 INFRASTRUCTURE — workspace.templates persistence.
//
// All queries go through the workspaceContext-bound pool (RLS gated by
// app.current_workspace). System templates (workspace_id IS NULL) are visible
// through the SELECT policy carve-out; mutations are policy-blocked on system
// rows by design — system rows are seeded via migration, never via API.

import type { Database } from '@nomik/platform';
import type { TemplateInsert, TemplateKind, TemplateRow, TemplateUpdate } from './types';
import type { TemplateRepository } from './TemplateRepository';

const SELECT_COLS = `
  id,
  workspace_id      AS "workspaceId",
  kind,
  slug,
  name,
  tagline,
  available,
  visibility,
  spec,
  created_at        AS "createdAt",
  updated_at        AS "updatedAt"
`;

export class PostgresTemplateRepository implements TemplateRepository {
  constructor(private readonly db: Database) {}

  async list(opts: { kind?: TemplateKind; availableOnly?: boolean } = {}): Promise<TemplateRow[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    if (opts.kind) {
      values.push(opts.kind);
      conditions.push(`kind = $${values.length}`);
    }
    if (opts.availableOnly) {
      conditions.push(`available = true`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    // System rows first (workspace-local overrides come second so a workspace
    // can shadow a system template by slug — UI dedupes on (kind, slug) and
    // prefers the workspace-local row).
    const sql = `
      SELECT ${SELECT_COLS}
      FROM workspace.templates
      ${where}
      ORDER BY workspace_id NULLS FIRST, kind, slug
    `;
    const result = await this.db.query<TemplateRow>(sql, values);
    return result.rows;
  }

  async getById(id: string): Promise<TemplateRow | null> {
    const result = await this.db.query<TemplateRow>(
      `SELECT ${SELECT_COLS} FROM workspace.templates WHERE id = $1`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async create(workspaceId: string, input: TemplateInsert): Promise<TemplateRow> {
    const result = await this.db.query<TemplateRow>(
      `
        INSERT INTO workspace.templates
          (workspace_id, kind, slug, name, tagline, available, visibility, spec)
        VALUES ($1, $2, $3, $4, $5, COALESCE($6, true), COALESCE($7, 'workspace'), $8::jsonb)
        RETURNING ${SELECT_COLS}
      `,
      [
        workspaceId,
        input.kind,
        input.slug,
        input.name,
        input.tagline ?? null,
        input.available ?? null,
        input.visibility ?? null,
        JSON.stringify(input.spec ?? {}),
      ],
    );
    return result.rows[0]!;
  }

  async update(id: string, input: TemplateUpdate): Promise<TemplateRow | null> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (col: string, value: unknown) => {
      values.push(value);
      sets.push(`${col} = $${values.length}`);
    };
    if (input.name !== undefined) push('name', input.name);
    if (input.tagline !== undefined) push('tagline', input.tagline);
    if (input.available !== undefined) push('available', input.available);
    if (input.visibility !== undefined) push('visibility', input.visibility);
    if (input.spec !== undefined) {
      values.push(JSON.stringify(input.spec));
      sets.push(`spec = $${values.length}::jsonb`);
    }
    if (sets.length === 0) return this.getById(id);
    values.push(id);
    const sql = `UPDATE workspace.templates SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING ${SELECT_COLS}`;
    const result = await this.db.query<TemplateRow>(sql, values);
    return result.rows[0] ?? null;
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.db.query(`DELETE FROM workspace.templates WHERE id = $1`, [id]);
    return (result.rowCount ?? 0) > 0;
  }
}
