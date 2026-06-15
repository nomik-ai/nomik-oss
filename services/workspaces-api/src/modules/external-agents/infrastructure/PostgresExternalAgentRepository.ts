// 🟡 INFRASTRUCTURE LAYER — Postgres external-agent repository (next-UX P4, mig 211).
//
// Every read/write runs under the request's `app.current_workspace` GUC (set by workspaceContext, or
// db.runInWorkspace in tests), so FORCEd RLS isolates every row by workspace. INSERTs stamp
// workspace_id from the GUC — unspoofable. The WHERE `workspace_id = …` clauses are defence-in-depth.

import { Database, QueryResult } from '@nomik/platform';
import type { Logger } from 'winston';
import type { ExternalAgentRepository } from '../domain/ExternalAgentRepository';
import type { ExternalAgent, RegisterExternalAgentInput, ExternalAgentStatus } from '../domain/types';

interface ExternalAgentDbRow {
  id: string;
  workspace_id: string;
  label: string;
  endpoint_url: string;
  granted_tools: string[];
  status: ExternalAgentStatus;
  created_by_principal_id: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
}

const WS = `current_setting('app.current_workspace', true)::uuid`;
const COLS = `id, workspace_id, label, endpoint_url, granted_tools, status, created_by_principal_id, created_at, updated_at, revoked_at`;

function mapRow(r: ExternalAgentDbRow): ExternalAgent {
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    label: r.label,
    endpointUrl: r.endpoint_url,
    grantedTools: Array.isArray(r.granted_tools) ? r.granted_tools : [],
    status: r.status,
    createdByPrincipalId: r.created_by_principal_id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    revokedAt: r.revoked_at,
  };
}

export class PostgresExternalAgentRepository implements ExternalAgentRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async register(input: RegisterExternalAgentInput): Promise<ExternalAgent> {
    const r: QueryResult<ExternalAgentDbRow> = await this.db.query(
      `INSERT INTO workspace.external_agent (workspace_id, label, endpoint_url, granted_tools, created_by_principal_id)
       VALUES (${WS}, $1, $2, $3::jsonb, $4)
       RETURNING ${COLS}`,
      [input.label, input.endpointUrl, JSON.stringify(input.grantedTools), input.createdByPrincipalId],
    );
    return mapRow(r.rows[0]);
  }

  async list(): Promise<ExternalAgent[]> {
    const r: QueryResult<ExternalAgentDbRow> = await this.db.query(
      `SELECT ${COLS} FROM workspace.external_agent WHERE workspace_id = ${WS} ORDER BY created_at DESC, id`,
    );
    return r.rows.map(mapRow);
  }

  async findById(id: string): Promise<ExternalAgent | null> {
    const r: QueryResult<ExternalAgentDbRow> = await this.db.query(
      `SELECT ${COLS} FROM workspace.external_agent WHERE id = $1 AND workspace_id = ${WS}`,
      [id],
    );
    return r.rowCount === 0 ? null : mapRow(r.rows[0]);
  }

  async revoke(id: string): Promise<ExternalAgent | null> {
    const r: QueryResult<ExternalAgentDbRow> = await this.db.query(
      `UPDATE workspace.external_agent
         SET status = 'revoked', revoked_at = now(), updated_at = now()
         WHERE id = $1 AND workspace_id = ${WS}
         RETURNING ${COLS}`,
      [id],
    );
    return r.rowCount === 0 ? null : mapRow(r.rows[0]);
  }
}
