// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Agent Repository Implementation

import { AgentRepository, PaginationOptions, AgentFilters, PaginatedResult } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId, WorkspaceId, AgentRole, AgentEngine, AgentPersona, AgentKind } from '@domain/entities/Agent';
import { Database } from '@nomik/platform';
import type { Logger } from 'winston';

// R2-NEW-2/3 defense-in-depth. Every read/mutate query carries this
// predicate in addition to FORCEd RLS. With the bootstrap role briefly
// rolsuper=t in Round 2, RLS was silently bypassed and findById / list
// leaked cross-tenant; the role demotion in scripts/db/consolidate-db.sh
// closed the boundary, but a future regression on the role attribute (or
// a query running under the bootstrap superuser for migrations / fixtures)
// would re-open it. The GUC-bound predicate cuts visibility at the query
// regardless of whether RLS is currently effective. `current_setting`'s
// missing_ok form returns NULL when the GUC is unset (no workspaceContext
// upstream); the nullif-then-cast collapses that to NULL so the predicate
// returns 0 rows — fail-CLOSED — instead of nothing or everything.
const WS_GUC_PREDICATE = `workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid`;

export class PostgresAgentRepository implements AgentRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async create(agent: Agent): Promise<Agent> {
    // R2-NEW-7: paired insert. OracleSeeder (workspaces-api) creates a fresh
    // workspace's Nomik by INSERTing the agent then upserting an
    // identity.principals row with the same agent_id — the
    // `principal_workspace_member_mirror_trigger` (agents-api migration 008)
    // then back-fills workspace_members. The user-facing POST /api/agents
    // path skipped step 2, so user-created agents had no principal and no
    // workspace_members row — requireRole rejected the agent JWT and the
    // member-listing UI didn't see the agent. Fix: do the same paired insert
    // here, in one transaction so a principal-insert failure rolls the agent
    // insert back. Principal upsert delegates to mig 150's
    // `identity.ensure_agent_principal` SECURITY DEFINER function — PG applies
    // principals_update USING (`id = current_principal`) to the new row when
    // ON CONFLICT DO NOTHING is present, which never matches a fresh agent id;
    // DEFINER context bypasses that check.
    return this.db.transaction(async (client) => {
      try {
        await client.query(
          `INSERT INTO agents (
             id, name, description, type, status, priority, owner_id, workspace_id,
             config, tags, last_execution, runtime_session_id, runtime_container_id,
             role, squad_id, engine, model, persona, kind, identity_text, persona_version,
             created_at, updated_at, skills, external_binding_id, granted_tools
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             $14, $15, $16, $17, $18::jsonb, $19, $20, $21,
             $22, $23, $24::text[], $25, $26::jsonb
           )`,
          [
            agent.id,
            agent.name,
            agent.description,
            agent.type,
            agent.status,
            agent.priority,
            agent.ownerId,
            agent.workspaceId,
            JSON.stringify(agent.config),
            JSON.stringify(agent.tags),
            agent.lastExecution,
            agent.runtimeSessionId,
            agent.runtimeContainerId,
            agent.role,
            agent.squadId,
            agent.engine,
            agent.model,
            JSON.stringify(agent.persona ?? {}),
            agent.kind,
            agent.identityText,
            agent.personaVersion,
            agent.createdAt,
            agent.updatedAt,
            agent.skills ?? [],
            agent.externalBindingId, // $25 — UUID or null
            agent.grantedTools != null ? JSON.stringify(agent.grantedTools) : null, // $26 — JSONB or null
          ],
        );
        await client.query(
          `SELECT identity.ensure_agent_principal($1, $2) AS id`,
          [agent.id, agent.name],
        );
        this.logger.debug('Agent + principal created in database', { id: agent.id });
        return agent;
      } catch (error: any) {
        this.logger.error('Failed to create agent', { error: error.message, agentId: agent.id });
        throw new Error(`Failed to create agent: ${error.message}`);
      }
    });
  }

  async findById(id: AgentId): Promise<Agent | null> {
    try {
      const query = `SELECT * FROM agents WHERE id = $1 AND ${WS_GUC_PREDICATE}`;
      const result = await this.db.query(query, [id]);

      if (result.rowCount === 0) {
        return null;
      }

      return this.mapToAgent(result.rows[0]);
    } catch (error: any) {
      this.logger.error('Failed to find agent by ID', {
        error: error.message,
        agentId: id
      });
      throw new Error(`Failed to find agent: ${error.message}`);
    }
  }

  async listInWorkspace(options: PaginationOptions = { offset: 0, limit: 50 }): Promise<PaginatedResult<Agent>> {
    try {
      const countResult = await this.db.query(`SELECT COUNT(*) as count FROM agents WHERE ${WS_GUC_PREDICATE}`);
      const total = parseInt(countResult.rows[0].count, 10);

      const dataResult = await this.db.query(
        `SELECT * FROM agents WHERE ${WS_GUC_PREDICATE} ORDER BY updated_at DESC LIMIT $1 OFFSET $2`,
        [options.limit, options.offset]
      );
      const agents = dataResult.rows.map((r) => this.mapToAgent(r));
      return { items: agents, total };
    } catch (error: any) {
      this.logger.error('Failed to list agents in workspace', { error: error.message });
      throw new Error(`Failed to list agents: ${error.message}`);
    }
  }

  async listInWorkspaceWithFilters(filters: AgentFilters, options: PaginationOptions = { offset: 0, limit: 50 }): Promise<PaginatedResult<Agent>> {
    try {
      // Workspace predicate is always-on; filters are appended.
      const conditions: string[] = [WS_GUC_PREDICATE];
      const params: any[] = [];
      let paramIndex = 1;

      if (filters.type) {
        conditions.push(`type = $${paramIndex}`);
        params.push(filters.type);
        paramIndex++;
      }
      if (filters.status) {
        conditions.push(`status = $${paramIndex}`);
        params.push(filters.status);
        paramIndex++;
      }
      if (filters.priority) {
        conditions.push(`priority = $${paramIndex}`);
        params.push(filters.priority);
        paramIndex++;
      }
      if (filters.search) {
        conditions.push(`(name ILIKE $${paramIndex} OR description ILIKE $${paramIndex})`);
        params.push(`%${filters.search}%`);
        paramIndex++;
      }
      if (filters.tags && filters.tags.length > 0) {
        conditions.push(`tags::jsonb ?| $${paramIndex}::text[]`);
        params.push(filters.tags);
        paramIndex++;
      }

      const whereClause = `WHERE ${conditions.join(' AND ')}`;

      const countQuery = `SELECT COUNT(*) as count FROM agents ${whereClause}`;
      const countResult = await this.db.query(countQuery, params);
      const total = parseInt(countResult.rows[0].count, 10);

      const dataQuery = `
        SELECT * FROM agents
        ${whereClause}
        ORDER BY updated_at DESC
        LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
      `;
      const dataResult = await this.db.query(dataQuery, [...params, options.limit, options.offset]);

      const agents = dataResult.rows.map((r) => this.mapToAgent(r));
      return { items: agents, total };
    } catch (error: any) {
      this.logger.error('Failed to list agents with filters', { error: error.message, filters });
      throw new Error(`Failed to list agents: ${error.message}`);
    }
  }

  async update(agent: Agent): Promise<Agent> {
    try {
      const query = `
        UPDATE agents SET
          name = $2, description = $3, status = $4, priority = $5,
          config = $6, tags = $7, last_execution = $8,
          runtime_session_id = $9, runtime_container_id = $10,
          role = $11, squad_id = $12, engine = $13, model = $14, persona = $15::jsonb,
          kind = $16,
          identity_text = $17,
          skills = $19,
          external_binding_id = $20,
          granted_tools = $21::jsonb,
          updated_at = $18
        WHERE id = $1 AND ${WS_GUC_PREDICATE}
      `;
      // persona_version is INTENTIONALLY not bumped here — domain UPDATEs from
      // this generic path (status/name/tags etc.) aren't persona edits. The
      // PATCH /persona route (mig 015 set_persona_for_agent helper, Phase 2b)
      // is the only writer that bumps persona_version atomically with the
      // patch — that's what makes If-Match meaningful.

      const params = [
        agent.id,
        agent.name,
        agent.description,
        agent.status,
        agent.priority,
        JSON.stringify(agent.config),
        JSON.stringify(agent.tags),
        agent.lastExecution,
        agent.runtimeSessionId,
        agent.runtimeContainerId,
        agent.role,
        agent.squadId,
        agent.engine,
        agent.model,
        JSON.stringify(agent.persona ?? {}),
        agent.kind,
        agent.identityText,
        agent.updatedAt,
        agent.skills ?? [], // $19 — TEXT[] (mig 026); native array param, same as the insert
        agent.externalBindingId, // $20 — UUID or null (mig 030)
        agent.grantedTools != null ? JSON.stringify(agent.grantedTools) : null, // $21 — JSONB or null
      ];

      const result = await this.db.query(query, params);

      if (result.rowCount === 0) {
        throw new Error('Agent not found');
      }

      this.logger.debug('Agent updated in database', { id: agent.id });
      return agent;
    } catch (error: any) {
      this.logger.error('Failed to update agent', {
        error: error.message,
        agentId: agent.id
      });
      throw new Error(`Failed to update agent: ${error.message}`);
    }
  }

  // Single-statement UPDATE guarded by `(engine, model) IS DISTINCT FROM ($1, $2)`
  // so a no-drift call is a no-op at the SQL layer — no row touched, no
  // updated_at bump, no triggers. RETURNING id lets us distinguish a "row
  // changed" from "already in sync" without a separate SELECT. WS_GUC_PREDICATE
  // keeps it RLS-scoped — cross-tenant agentId resolves to 0 rows = silent
  // no-op (same posture as the rest of the repo).
  async reconcileRuntimeIdentity(id: AgentId, engine: string, model: string, provider?: string): Promise<boolean> {
    // LLM-INTEGRATION-UNIFIED — `provider` (the per-agent LLM connector kind) is
    // persisted into agent.persona.provider (JSONB) when non-empty so the pin
    // survives respawn (StartAgentUseCase reads agent.persona). Empty/absent
    // leaves persona untouched (oracle/claude-lane reconciles, unchanged behavior).
    // The WHERE guard also fires on a provider-only change (same engine/model).
    const pin = (provider ?? '').trim();
    try {
      const result = await this.db.query(
        `UPDATE agents
            SET engine = $2, model = $3,
                persona = CASE WHEN $4 <> ''
                               THEN jsonb_set(COALESCE(persona, '{}'::jsonb), '{provider}', to_jsonb($4::text))
                               ELSE persona END,
                updated_at = NOW()
          WHERE id = $1
            AND ${WS_GUC_PREDICATE}
            AND ( (engine, model) IS DISTINCT FROM ($2, $3)
                  OR ($4 <> '' AND COALESCE(persona->>'provider', '') IS DISTINCT FROM $4) )
          RETURNING id`,
        [id, engine, model, pin],
      );
      const changed = (result.rowCount ?? 0) > 0;
      if (changed) {
        this.logger.info('Agent runtime identity reconciled', { id, engine, model, ...(pin ? { provider: pin } : {}) });
      }
      return changed;
    } catch (error: any) {
      this.logger.error('Failed to reconcile agent runtime identity', {
        error: error.message,
        agentId: id,
        engine,
        model,
      });
      throw new Error(`Failed to reconcile agent runtime identity: ${error.message}`);
    }
  }

  async delete(id: AgentId): Promise<boolean> {
    try {
      const query = `DELETE FROM agents WHERE id = $1 AND ${WS_GUC_PREDICATE}`;
      const result = await this.db.query(query, [id]);

      this.logger.debug('Agent deleted from database', { id });
      return result.rowCount > 0;
    } catch (error: any) {
      this.logger.error('Failed to delete agent', {
        error: error.message,
        agentId: id
      });
      throw new Error(`Failed to delete agent: ${error.message}`);
    }
  }

  // next-UX P4 frame 22 (A3) — resolve an external agent's brain endpoint via the
  // agent.external_binding_endpoint SECDEF (mig 031). The function is workspace-gated + active-only and
  // returns NULL on any miss, so a revoked/cross-workspace/absent binding yields null → the caller
  // (StartAgentUseCase) fails closed. No RLS context needed: the SECDEF gates on the explicit p_workspace.
  async resolveExternalEndpoint(bindingId: string, workspaceId: string): Promise<string | null> {
    try {
      const r = await this.db.query<{ url: string | null }>(
        'SELECT agent.external_binding_endpoint($1, $2) AS url',
        [bindingId, workspaceId],
      );
      return r.rows[0]?.url ?? null;
    } catch (error: any) {
      this.logger.error('Failed to resolve external agent endpoint', { error: error.message, bindingId });
      throw new Error(`Failed to resolve external agent endpoint: ${error.message}`);
    }
  }

  private mapToAgent(row: any): Agent {
    try {
      return new Agent({
        id: row.id as AgentId,
        name: row.name,
        description: row.description,
        type: row.type,
        status: row.status,
        priority: row.priority,
        ownerId: row.owner_id as UserId,
        workspaceId: row.workspace_id as WorkspaceId,
        // jsonb columns come back already-parsed; tolerate legacy TEXT rows too.
        config: typeof row.config === 'string' ? JSON.parse(row.config) : (row.config ?? {}),
        tags: typeof row.tags === 'string' ? JSON.parse(row.tags) : (row.tags ?? []),
        // skills TEXT[] (migration 026) comes back as a JS array; default [] for
        // rows read before the migration (test fixtures / mock dbs).
        skills: Array.isArray(row.skills) ? (row.skills as string[]) : [],
        lastExecution: row.last_execution ? new Date(row.last_execution) : undefined,
        runtimeSessionId: row.runtime_session_id ?? null,
        runtimeContainerId: row.runtime_container_id ?? null,
        role: (row.role ?? null) as AgentRole | null,
        squadId: row.squad_id ?? null,
        // external-brain link (mig 030): external_binding_id UUID + granted_tools JSONB (parsed by pg).
        // NULL for in-sandbox agents + pre-migration rows.
        externalBindingId: row.external_binding_id ?? null,
        grantedTools: Array.isArray(row.granted_tools) ? (row.granted_tools as string[]) : null,
        engine: (row.engine ?? null) as AgentEngine | null,
        model: row.model ?? null,
        // persona jsonb comes back parsed; tolerate legacy TEXT rows.
        persona: (typeof row.persona === 'string'
          ? JSON.parse(row.persona)
          : (row.persona ?? {})) as AgentPersona,
        // mig 020: kind is NOT NULL DEFAULT 'specialist'; ?? specialist guards
        // against a row read before the migration ran (test fixtures, mock dbs).
        kind: ((row.kind ?? 'specialist') as AgentKind),
        // mig 021: identity_text nullable (force-re-edit for specialists);
        // persona_version NOT NULL DEFAULT 1.
        identityText: row.identity_text ?? null,
        personaVersion: row.persona_version ?? 1,
        createdAt: new Date(row.created_at),
        updatedAt: new Date(row.updated_at)
      });
    } catch (error: any) {
      this.logger.error('Failed to map database row to Agent', {
        error: error.message,
        row
      });
      throw new Error(`Failed to map agent data: ${error.message}`);
    }
  }
}