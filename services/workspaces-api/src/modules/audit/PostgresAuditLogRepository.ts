// 🟡 INFRASTRUCTURE LAYER - WS11 §4 audit log persistence.
//
// Inserts + reads against workspace.workspace_audit_log (migration 070).
// RLS context: the caller (AuditLogService) wraps inserts in
// db.runInWorkspace({ workspaceId }) so the audit_log_isolation policy passes;
// the controller's GET endpoints arrive with the workspaceContext middleware
// already binding the GUC, so plain SELECT statements scope automatically.

import { Database } from '@nomik/platform';
import type { AuditEmitInput, AuditEntry, AuditListQuery, AuditOutcome } from './types';
import type { AuditLogRepository } from './AuditLogRepository';

interface AuditDbRow {
  id: string;
  workspace_id: string;
  principal_id: string | null;
  primitive: string;
  ctx: Record<string, unknown> | null;
  outcome: AuditOutcome;
  created_at: string;
}

function toEntry(r: AuditDbRow): AuditEntry {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    principalId: r.principal_id,
    primitive: r.primitive,
    ctx: r.ctx ?? {},
    outcome: r.outcome,
    createdAt: r.created_at,
  };
}

export class PostgresAuditLogRepository implements AuditLogRepository {
  constructor(private readonly db: Database) {}

  async insert(input: AuditEmitInput): Promise<AuditEntry> {
    const outcome: AuditOutcome = input.outcome ?? 'ok';
    const r = await this.db.query<AuditDbRow>(
      `INSERT INTO workspace.workspace_audit_log
         (workspace_id, principal_id, primitive, ctx, outcome)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id, workspace_id, principal_id, primitive, ctx, outcome, created_at`,
      [
        input.workspaceId,
        input.principalId,
        input.primitive,
        JSON.stringify(input.ctx ?? {}),
        outcome,
      ]
    );
    return toEntry(r.rows[0]);
  }

  // Per-workspace list. workspaceContext middleware binds the GUC before this
  // runs, so the policy filters; no explicit workspace_id in the WHERE clause
  // is needed for correctness — but we keep it for index selectivity on the
  // (workspace_id, created_at DESC) index.
  async list(workspaceId: string, opts: AuditListQuery = {}): Promise<AuditEntry[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const params: unknown[] = [workspaceId, limit];
    let where = `workspace_id = $1`;
    if (opts.primitive) {
      params.push(opts.primitive);
      where += ` AND primitive = $${params.length}`;
    }
    if (opts.since) {
      params.push(opts.since);
      where += ` AND created_at >= $${params.length}`;
    }
    const r = await this.db.query<AuditDbRow>(
      `SELECT id, workspace_id, principal_id, primitive, ctx, outcome, created_at
         FROM workspace.workspace_audit_log
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT $2`,
      params
    );
    return r.rows.map(toEntry);
  }

  async getById(workspaceId: string, id: string): Promise<AuditEntry | null> {
    const r = await this.db.query<AuditDbRow>(
      `SELECT id, workspace_id, principal_id, primitive, ctx, outcome, created_at
         FROM workspace.workspace_audit_log
        WHERE workspace_id = $1 AND id = $2
        LIMIT 1`,
      [workspaceId, id]
    );
    return r.rows[0] ? toEntry(r.rows[0]) : null;
  }
}
