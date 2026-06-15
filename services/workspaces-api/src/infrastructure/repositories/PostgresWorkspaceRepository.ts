// 🟡 INFRASTRUCTURE LAYER - PostgreSQL Workspace Repository Implementation

import { Database, QueryResult, encryptSecret, generateAccount, getTierLimits } from '@nomik/platform';
import type { Logger } from 'winston';
import { v4 as uuidv4 } from 'uuid';
import { retireWorkspaceAgents } from '../../application/services/retireWorkspaceAgents';
import { liveEnv } from '../config/environment';
import type {
  WorkspaceRow,
  WorkspaceCreateData,
  WorkspaceUpdateData,
  PaginationOptions,
  PaginatedWorkspaces,
  CreateWorkspaceResult,
  WorkspaceRepository
} from '../../domain/repositories/WorkspaceRepository';

// Re-export the contract types so existing importers of this module keep
// resolving them from their current home.
export type {
  WorkspaceRow,
  WorkspaceCreateData,
  WorkspaceUpdateData,
  PaginationOptions,
  PaginatedWorkspaces,
  CreateWorkspaceResult,
  WorkspaceRepository
} from '../../domain/repositories/WorkspaceRepository';

// All reads/writes run under the request's workspace/principal RLS context (set by
// workspaceContext/principalContext), so methods take no userId access arg — RLS is
// the access boundary, not an owner_id filter.
export class PostgresWorkspaceRepository implements WorkspaceRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async create(data: WorkspaceCreateData): Promise<CreateWorkspaceResult> {
    try {
      // App-generated id (not RETURNING): under FORCEd RLS, INSERT...RETURNING
      // would apply the SELECT policy to the new row, which the creator can't see
      // until they're a member. So insert, add the owner membership (D7), then read
      // the row back — now visible via membership. The principal is guaranteed by
      // principalContext, satisfying the workspaces INSERT policy.
      const id = uuidv4();

      // PR4 P3 phase 2: mint the workspace's NATS account before the INSERT. The
      // operator seed is required at boot (see server.ts); refuse to create workspaces
      // without it — every workspace MUST have a broker-level tenant boundary, no
      // dual-mode. The account seed is encrypted via PR5 vault crypto AAD-bound to
      // the workspaceId so a row copied between tenants fails to decrypt.
      const operatorSeed = liveEnv.natsOperatorSeed();
      if (!operatorSeed) {
        throw new Error('NATS_OPERATOR_SEED is required to create a workspace (PR4 P3 phase 2 — every workspace is a NATS account)');
      }
      // Production hardening — every new workspace starts on the Free tier
      // (the billing.subscription row hasn't been created yet at this point;
      // the Stripe webhook upgrades it asynchronously). Per-tier NATS limits
      // ride on the signed account JWT so the broker enforces conn/sub/payload
      // ceilings at the wire layer, not just the API gate. A tier change
      // re-mints the account JWT via WS9's PlanTierSync flow.
      const account = await generateAccount(operatorSeed, id, {
        limits: getTierLimits('free'),
      });
      const seedCiphertext = encryptSecret(account.seed, id);

      // Bind app.current_workspace BEFORE the workspaces INSERT (not after).
      // The AFTER INSERT trigger `seed_oracle_quota` (migration 103) fires
      // SECURITY DEFINER as agentworkspace_app — NOT bypassrls under D50 —
      // and inserts into workspace.oracle_quota whose policy requires
      // `workspace_id = app.current_workspace`. Without the GUC bound, the
      // trigger's insert is rejected and the workspace POST 500s. Locally
      // dev's `agentworkspace` role is bypassrls so the trigger silently
      // works; CI's D50 lockdown exposes the bug. Bind here so the trigger
      // sees the new id while still satisfying the workspaces_insert policy
      // (which checks app.current_principal, not workspace).
      await this.db.query(
        `SELECT set_config('app.current_workspace', $1, false)`,
        [id]
      );

      await this.db.query(
        `INSERT INTO workspace.workspaces
           (id, name, description, type, owner_id, settings, visibility,
            nats_account_public_key, nats_account_jwt, nats_account_seed_ciphertext,
            kind, created_at, updated_at, last_accessed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW(), NOW(), NOW())`,
        [
          id,
          data.name,
          data.description || null,
          data.type || 'standard',
          data.ownerId,
          data.settings ? JSON.stringify(data.settings) : '{}',
          data.visibility || 'private',
          account.publicKey,
          account.jwt,
          seedCiphertext,
          data.kind || 'team'
        ]
      );

      // D45: seed the new owner's context_prefs from their identity.principals
      // .context_default in the same INSERT (resolved at write time, no NULL state).
      await this.db.query(
        `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role, context_prefs)
         SELECT $1, p.id, 'owner', COALESCE(p.context_default, '{}'::jsonb)
         FROM identity.principals p WHERE p.user_id = $2
         ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
        [id, data.ownerId]
      );

      const result: QueryResult<WorkspaceRow> = await this.db.query(
        `SELECT id, name, description, type, kind, status, owner_id, settings, visibility,
                created_at, updated_at, last_accessed_at, is_archived
         FROM workspace.workspaces WHERE id = $1`,
        [id]
      );
      if (result.rowCount === 0) {
        throw new Error('Failed to create workspace');
      }
      const workspace = result.rows[0];

      // NATS account JWT push has moved to CreateWorkspaceUseCase, AFTER the
      // bootstrap TX commits — a broker outage at create time must never unwind
      // the workspace row (or the Oracle seed). The use case calls
      // NatsAccountPusher.pushOne(accountJwt, workspace.id) post-commit; the
      // boot-time backfill remains the safety net for missed pushes.

      this.logger.info('Workspace created successfully', {
        workspaceId: workspace.id,
        name: data.name,
        ownerId: data.ownerId,
        type: data.type
      });

      return { workspace, accountJwt: account.jwt };

    } catch (error: any) {
      this.logger.error('Failed to create workspace', {
        name: data.name,
        ownerId: data.ownerId,
        error: error.message,
        code: error.code
      });

      if (error.code === 'DUPLICATE_KEY_ERROR') {
        const duplicateError = new Error('Workspace with this name already exists for this user');
        (duplicateError as any).code = 'WORKSPACE_NAME_EXISTS';
        throw duplicateError;
      }

      throw error;
    }
  }

  async findById(id: string): Promise<WorkspaceRow | null> {
    try {
      // RLS scopes visibility to the active workspace; this only adds the
      // not-archived filter.
      const query = `
        SELECT
          w.id, w.name, w.description, w.type, w.kind, w.status, w.owner_id,
          w.settings, w.visibility, w.created_at, w.updated_at,
          w.last_accessed_at, w.is_archived
        FROM workspace.workspaces w
        WHERE w.id = $1 AND w.is_archived = false
      `;

      const result: QueryResult<WorkspaceRow> = await this.db.query(query, [id]);
      return result.rowCount === 0 ? null : result.rows[0];

    } catch (error: any) {
      this.logger.error('Failed to find workspace by ID', { workspaceId: id, error: error.message });
      throw error;
    }
  }

  async findPersonalByOwner(ownerId: string): Promise<WorkspaceRow | null> {
    try {
      // The owner is always a member (owner role) of their personal space, so the
      // RLS `workspaces_select` policy admits the row when this runs under the
      // caller's principalContext. `owner_id = $1` narrows to THEIR personal space;
      // `kind = 'personal'` + the migration-200 partial-unique index guarantee ≤1.
      // Archived state is intentionally NOT filtered — the unique index blocks a
      // second personal INSERT regardless of is_archived, so the ensure path must
      // see the same row the index sees, or it would loop create→conflict forever.
      const result: QueryResult<WorkspaceRow> = await this.db.query(
        `SELECT id, name, description, type, kind, status, owner_id, settings, visibility,
                created_at, updated_at, last_accessed_at, is_archived
         FROM workspace.workspaces
         WHERE owner_id = $1 AND kind = 'personal'
         LIMIT 1`,
        [ownerId]
      );
      return result.rowCount === 0 ? null : result.rows[0];

    } catch (error: any) {
      this.logger.error('Failed to find personal workspace', { ownerId, error: error.message });
      throw error;
    }
  }

  // List the workspaces visible to the current request: exactly the caller's
  // memberships (D7). The RLS `workspaces_select` policy is the structural
  // gate; this EXISTS predicate is defense-in-depth so the result is correct
  // even on a connection whose role bypasses RLS (boot path, future migration
  // helpers, a privileged pool used by mistake). Mirrors `countMembers`.
  // `current_setting('app.current_principal', true)` resolves to '' when
  // unset → EXISTS is false → deny-by-default.
  async listAccessible(options: PaginationOptions = { page: 1, limit: 20 }): Promise<PaginatedWorkspaces> {
    try {
      const offset = (options.page - 1) * options.limit;
      const whereConditions: string[] = [
        'w.is_archived = false',
        `EXISTS (
           SELECT 1 FROM workspace.workspace_members m
            WHERE m.workspace_id = w.id
              AND m.principal_id::text = current_setting('app.current_principal', true)
              AND current_setting('app.current_principal', true) <> ''
         )`,
      ];
      const params: any[] = [];
      let paramIndex = 1;

      // Add search filter
      if (options.search) {
        whereConditions.push(`(w.name ILIKE $${paramIndex} OR w.description ILIKE $${paramIndex})`);
        params.push(`%${options.search}%`);
        paramIndex++;
      }

      // Add type filter
      if (options.type) {
        whereConditions.push(`w.type = $${paramIndex}`);
        params.push(options.type);
        paramIndex++;
      }

      // Add status filter
      if (options.status) {
        whereConditions.push(`w.status = $${paramIndex}`);
        params.push(options.status);
        paramIndex++;
      }

      // Get total count
      const countQuery = `
        SELECT COUNT(*) as total
        FROM workspace.workspaces w
        WHERE ${whereConditions.join(' AND ')}
      `;

      const countResult = await this.db.query(countQuery, params);
      const total = parseInt(countResult.rows[0].total);

      // Get paginated workspaces
      const workspacesQuery = `
        SELECT
          w.id, w.name, w.description, w.type, w.kind, w.status, w.owner_id, w.org_id,
          w.settings, w.visibility, w.created_at, w.updated_at,
          w.last_accessed_at, w.is_archived
        FROM workspace.workspaces w
        WHERE ${whereConditions.join(' AND ')}
        ORDER BY w.last_accessed_at DESC, w.updated_at DESC
        LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
      `;

      params.push(options.limit, offset);

      const result: QueryResult<WorkspaceRow> = await this.db.query(workspacesQuery, params);

      const totalPages = Math.ceil(total / options.limit);

      return {
        workspaces: result.rows,
        pagination: {
          page: options.page,
          limit: options.limit,
          total,
          totalPages,
          hasNext: options.page < totalPages,
          hasPrev: options.page > 1
        }
      };

    } catch (error: any) {
      this.logger.error('Failed to list accessible workspaces', {
        options,
        error: error.message
      });
      throw error;
    }
  }

  async update(id: string, data: WorkspaceUpdateData): Promise<WorkspaceRow> {
    try {
      const setClause: string[] = [];
      const values: any[] = [];
      let paramIndex = 1;

      if (data.name !== undefined) {
        setClause.push(`name = $${paramIndex++}`);
        values.push(data.name);
      }

      if (data.description !== undefined) {
        setClause.push(`description = $${paramIndex++}`);
        values.push(data.description);
      }

      if (data.type !== undefined) {
        setClause.push(`type = $${paramIndex++}`);
        values.push(data.type);
      }

      if (data.settings !== undefined) {
        setClause.push(`settings = $${paramIndex++}`);
        values.push(JSON.stringify(data.settings));
      }

      if (data.visibility !== undefined) {
        setClause.push(`visibility = $${paramIndex++}`);
        values.push(data.visibility);
      }

      if (data.status !== undefined) {
        setClause.push(`status = $${paramIndex++}`);
        values.push(data.status);
      }

      setClause.push(`updated_at = NOW()`);
      values.push(id);

      // RLS (update policy) ensures only the active workspace can be modified.
      const query = `
        UPDATE workspace.workspaces
        SET ${setClause.join(', ')}
        WHERE id = $${paramIndex++}
        RETURNING
          id, name, description, type, kind, status, owner_id,
          settings, visibility, created_at, updated_at,
          last_accessed_at, is_archived
      `;

      const result: QueryResult<WorkspaceRow> = await this.db.query(query, values);

      if (result.rowCount === 0) {
        throw new Error('Workspace not found or access denied');
      }

      this.logger.info('Workspace updated successfully', {
        workspaceId: id,
        updates: Object.keys(data)
      });

      return result.rows[0];

    } catch (error: any) {
      this.logger.error('Failed to update workspace', {
        workspaceId: id,
        updates: data,
        error: error.message
      });
      throw error;
    }
  }

  async delete(id: string): Promise<boolean> {
    try {
      // Soft delete; RLS (update policy) scopes it to the active workspace.
      const query = `
        UPDATE workspace.workspaces
        SET is_archived = true, updated_at = NOW()
        WHERE id = $1
      `;

      const result = await this.db.query(query, [id]);

      if (result.rowCount > 0) {
        this.logger.info('Workspace deleted successfully', { workspaceId: id });
        // D49 — soft-archive must retire the workspace's agents too, else they
        // linger as zombie 'active' rows forever (StuckAgentReconciler skips
        // archived workspaces). Fail-soft: never blocks the archive.
        await retireWorkspaceAgents(id, this.logger);
        return true;
      }

      return false;

    } catch (error: any) {
      this.logger.error('Failed to delete workspace', { workspaceId: id, error: error.message });
      throw error;
    }
  }

  async updateLastAccessed(id: string): Promise<void> {
    try {
      const query = `
        UPDATE workspace.workspaces
        SET last_accessed_at = NOW()
        WHERE id = $1
      `;

      await this.db.query(query, [id]);

    } catch (error: any) {
      this.logger.error('Failed to update workspace last accessed', {
        workspaceId: id,
        error: error.message
      });
      // Don't throw error for last accessed update failures
    }
  }
}