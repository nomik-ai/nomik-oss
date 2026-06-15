// 🟡 INFRASTRUCTURE — reads a workspace's suite-module FLAG overrides (workspace.feature_flag, mig 220).
// The table is FORCE RLS on app.current_workspace, so the read only returns rows when the caller is bound
// to the workspace (the suite read runs scoped); the explicit workspace_id filter is defense-in-depth.
// Fail-closed: any read error → {} (no overrides → the resolver uses each module's static `ramped`).

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';

export class FeatureFlagReader {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  async getFlags(workspaceId: string): Promise<Record<string, boolean>> {
    try {
      const r = await this.db.query<{ module_id: string; enabled: boolean }>(
        `SELECT module_id, enabled FROM workspace.feature_flag WHERE workspace_id = $1`,
        [workspaceId],
      );
      const flags: Record<string, boolean> = {};
      for (const row of r.rows) flags[row.module_id] = row.enabled;
      return flags;
    } catch (error: any) {
      // No overrides on error — the resolver falls back to each module's baked `ramped` (fail-closed).
      this.logger.warn('feature_flag read failed; using static module flags', { error: error.message, workspaceId });
      return {};
    }
  }
}
