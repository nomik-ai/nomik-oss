// 🟡 INFRASTRUCTURE LAYER - workspace kill-switch (G23 second half).
//
// All reads/writes under the workspace's FORCEd RLS context — the active workspace
// IS the target. set/clear write the row's three killswitch_* columns; get returns
// the trio for the controller to surface. Owner-only at the API layer.

import { Database, invalidateKillswitchCache } from '@nomik/platform';
import type { Logger } from 'winston';
import type { KillswitchRecord, KillswitchRepository } from '../../domain/repositories/KillswitchRepository';

export type { KillswitchRecord, KillswitchRepository } from '../../domain/repositories/KillswitchRepository';

export class PostgresKillswitchRepository implements KillswitchRepository {
  constructor(
    private readonly db: Database,
    private readonly logger: Logger
  ) {}

  async get(workspaceId: string): Promise<KillswitchRecord | null> {
    const r = await this.db.query<{
      killswitch_at: Date | null;
      killswitch_by_principal_id: string | null;
      killswitch_reason: string | null;
    }>(
      `SELECT killswitch_at, killswitch_by_principal_id, killswitch_reason
       FROM workspace.workspaces WHERE id = $1`,
      [workspaceId]
    );
    const row = r.rows[0];
    if (!row) return null;
    return {
      workspaceId,
      paused: row.killswitch_at !== null,
      pausedAt: row.killswitch_at,
      byPrincipalId: row.killswitch_by_principal_id,
      reason: row.killswitch_reason
    };
  }

  async set(workspaceId: string, principalId: string, reason: string | null): Promise<KillswitchRecord | null> {
    const r = await this.db.query(
      `UPDATE workspace.workspaces
       SET killswitch_at = now(), killswitch_by_principal_id = $2, killswitch_reason = $3
       WHERE id = $1`,
      [workspaceId, principalId, reason]
    );
    if (r.rowCount === 0) return null;
    // Local + fleet invalidation — without this, the 30s killswitch cache TTL would
    // leave OTHER *-api processes serving "paused: false" for up to 30s after pause.
    invalidateKillswitchCache(workspaceId);
    this.db.notifyAuthzInvalidate?.('killswitch', { workspaceId });
    this.logger.warn('Workspace kill-switch ON', { workspaceId, principalId, reason });
    return this.get(workspaceId);
  }

  async clear(workspaceId: string): Promise<KillswitchRecord | null> {
    const r = await this.db.query(
      `UPDATE workspace.workspaces
       SET killswitch_at = NULL, killswitch_by_principal_id = NULL, killswitch_reason = NULL
       WHERE id = $1`,
      [workspaceId]
    );
    if (r.rowCount === 0) return null;
    invalidateKillswitchCache(workspaceId);
    this.db.notifyAuthzInvalidate?.('killswitch', { workspaceId });
    this.logger.info('Workspace kill-switch OFF', { workspaceId });
    return this.get(workspaceId);
  }
}
