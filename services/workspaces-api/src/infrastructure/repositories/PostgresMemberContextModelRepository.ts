// 🟡 INFRASTRUCTURE LAYER - WS7 §2.6 (D44/D46/D47) — model-of-you store.
//
// Reads/writes workspace.member_context_model (migration 015). Each row is a
// Nomik inference; rows are immutable (versioned) so the timeline is
// glass-box queryable. workspace_members.current_context_model_id pins the
// latest version for fast assembly.
//
// Workspace scoping is enforced at TWO layers (defense in depth):
//   1. App-level: every read/write WHERE-filters on workspace_id explicitly.
//   2. DB-level: FORCEd RLS on member_context_model + workspace_members
//      (migrations 015, 090) bound to `app.current_workspace` via
//      workspaceContext middleware (the routes already do this).
// `get_other` (reading another member's model) is gated at the capability
// layer by `member_context.get_other` (owner-only); the workspace policy
// admits any same-workspace SELECT, so the route gate is the access control.

import type { Database } from '@nomik/platform';
import type { MemberContextModelRow, MemberContextModelRepository } from '../../domain/repositories/MemberContextModelRepository';

export type { MemberContextModelRow, MemberContextModelRepository } from '../../domain/repositories/MemberContextModelRepository';

export class PostgresMemberContextModelRepository implements MemberContextModelRepository {
  constructor(private readonly db: Database) {}

  /** Fetch the latest (pinned) model row for `principalId` in `workspaceId`.
   *  NULL = the member has no Nomik-curated model yet (typical for an
   *  invited member before the D46 assemble_starter flow runs). */
  async getCurrent(workspaceId: string, principalId: string): Promise<MemberContextModelRow | null> {
    const r = await this.db.query<MemberContextModelRow>(
      `SELECT m.id, m.workspace_id, m.principal_id, m.version, m.model, m.reason, m.author, m.created_at
       FROM workspace.member_context_model m
       JOIN workspace.workspace_members wm
         ON wm.current_context_model_id = m.id
       WHERE m.workspace_id = $1 AND wm.principal_id = $2`,
      [workspaceId, principalId]
    );
    return r.rows[0] ?? null;
  }

  /** Return the full versioned history for `principalId` in `workspaceId`
   *  (newest first). Used by the glass-box surface — every inference visible
   *  + per-row editable per D47. */
  async listVersions(workspaceId: string, principalId: string, limit = 50): Promise<MemberContextModelRow[]> {
    const r = await this.db.query<MemberContextModelRow>(
      `SELECT id, workspace_id, principal_id, version, model, reason, author, created_at
       FROM workspace.member_context_model
       WHERE workspace_id = $1 AND principal_id = $2
       ORDER BY version DESC
       LIMIT $3`,
      [workspaceId, principalId, limit]
    );
    return r.rows;
  }

  /** Append a new model-of-you version for `principalId`. The active
   *  workspace's GUC binds the `workspace_id` via the workspaceContext
   *  middleware (FORCE RLS WITH CHECK). Pins the new row as the current
   *  version on `workspace_members.current_context_model_id`. */
  async append(args: {
    workspaceId: string;
    principalId: string;
    model: Record<string, unknown>;
    reason: string;
    author?: string;
  }): Promise<MemberContextModelRow> {
    return this.db.transaction(async (client) => {
      const next = await client.query<{ next_version: number }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM workspace.member_context_model
         WHERE workspace_id = $1 AND principal_id = $2`,
        [args.workspaceId, args.principalId]
      );
      const version = next.rows[0]?.next_version ?? 1;
      const inserted = await client.query<MemberContextModelRow>(
        `INSERT INTO workspace.member_context_model
           (workspace_id, principal_id, version, model, reason, author)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         RETURNING id, workspace_id, principal_id, version, model, reason, author, created_at`,
        [
          args.workspaceId,
          args.principalId,
          version,
          JSON.stringify(args.model),
          args.reason,
          args.author ?? 'oracle'
        ]
      );
      const row = inserted.rows[0];
      // Pin the latest as current. Uses a direct UPDATE — workspace_members
      // is RLS-FORCEd; the GUC binding admits this row.
      await client.query(
        `UPDATE workspace.workspace_members
            SET current_context_model_id = $1
          WHERE workspace_id = $2 AND principal_id = $3`,
        [row.id, args.workspaceId, args.principalId]
      );
      return row;
    });
  }
}
