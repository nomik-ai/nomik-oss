// 🟡 INFRASTRUCTURE — the per-workspace module INSTALLED registry (workspace.module_config, mig 221). A
// row = the module is installed (activated) for the workspace. FORCE RLS on app.current_workspace, so the
// suite read + the install/uninstall routes (all scoped) only touch this workspace's rows. The read is
// fail-closed (any error → none installed).

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';

export class ModuleConfigRepository {
  constructor(private readonly db: Database, private readonly logger: Logger) {}

  /** The module ids this workspace has installed. Fail-closed → empty on error. */
  async getInstalled(workspaceId: string): Promise<Set<string>> {
    try {
      const r = await this.db.query<{ module_id: string }>(
        `SELECT module_id FROM workspace.module_config WHERE workspace_id = $1 AND status = 'installed'`,
        [workspaceId],
      );
      return new Set(r.rows.map((row) => row.module_id));
    } catch (error: any) {
      this.logger.warn('module_config read failed; treating as none installed', { error: error.message, workspaceId });
      return new Set();
    }
  }

  /** Activate a module for the workspace (idempotent). */
  async install(workspaceId: string, moduleId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.module_config (workspace_id, module_id, status)
         VALUES ($1, $2, 'installed')
       ON CONFLICT (workspace_id, module_id) DO UPDATE SET status = 'installed', installed_at = now()`,
      [workspaceId, moduleId],
    );
  }

  /** Deactivate a module for the workspace. Returns true if a row was removed (idempotent). */
  async uninstall(workspaceId: string, moduleId: string): Promise<boolean> {
    const r = await this.db.query(
      `DELETE FROM workspace.module_config WHERE workspace_id = $1 AND module_id = $2`,
      [workspaceId, moduleId],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
