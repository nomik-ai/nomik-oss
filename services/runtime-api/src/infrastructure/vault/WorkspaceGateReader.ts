// 🟡 INFRASTRUCTURE LAYER — runtime-api gate readers.
//
// Two policy gates that CreateSessionUseCase consults before booting a container:
//
//   • fleet_status — added by migration 102. 'active' iff at least one LLM-kind
//     connector_binding for the workspace is currently active. 'dormant' → specialist sessions
//     return 412 'fleet-dormant'. Oracle sessions bypass this gate entirely (they run on
//     Nomik-hosted Sonnet, not the workspace's BYO key).
//
//   • workspace.oracle_quota — added by migration 103. Per-workspace token counter with
//     soft/hard caps from D60 (1M/2M free, 10M/20M paid). 'hard_capped' → Oracle session-create
//     returns 429 'quota-exhausted'; in-flight turns finish. Specialist sessions ignore this
//     counter. The DB table name is renamed to `oracle_quota` in migration 182.
//
// Both reads are RLS-scoped — `db.runInWorkspace` binds `app.current_workspace` so the FORCEd
// policies fire. Cross-tenant ids return null/undefined (defense-in-depth on top of the
// runtime's principal-context check).

import { Database } from '@nomik/platform';

export type FleetStatus = 'dormant' | 'active';
export type OracleQuotaStatus = 'ok' | 'warn' | 'hard_capped';

export class WorkspaceGateReader {
  constructor(private readonly db: Database) {}

  /** Returns the current fleet_status for the workspace. 'dormant' is the default; the DB
   *  trigger flips it to 'active' when an LLM connector becomes active. Returns 'dormant' if
   *  the workspace row isn't visible (cross-tenant) — fail-closed. */
  async getFleetStatus(workspaceId: string): Promise<FleetStatus> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ fleet_status: FleetStatus }>(
        `SELECT fleet_status FROM workspace.workspaces WHERE id = $1 LIMIT 1`,
        [workspaceId],
      );
      return r.rows[0]?.fleet_status ?? 'dormant';
    });
  }

  /** Returns the Oracle quota status — pre-computed thresholds (D60):
   *    tokens_used >= hard_cap → 'hard_capped'
   *    tokens_used >= soft_cap → 'warn'
   *    else                    → 'ok'
   *  Returns 'hard_capped' if the row isn't visible (fail-closed). Reads from
   *  workspace.oracle_quota (renamed to oracle_quota in migration 182). */
  async getOracleQuotaStatus(workspaceId: string): Promise<OracleQuotaStatus> {
    return this.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.db.query<{ tokens_used: string; soft_cap: string; hard_cap: string }>(
        `SELECT tokens_used, soft_cap, hard_cap FROM workspace.oracle_quota
          WHERE workspace_id = $1 LIMIT 1`,
        [workspaceId],
      );
      const row = r.rows[0];
      if (!row) return 'hard_capped'; // fail-closed when the row isn't there
      const used = BigInt(row.tokens_used);
      const soft = BigInt(row.soft_cap);
      const hard = BigInt(row.hard_cap);
      if (used >= hard) return 'hard_capped';
      if (used >= soft) return 'warn';
      return 'ok';
    });
  }
}
