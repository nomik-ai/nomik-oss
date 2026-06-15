// Oracle quota module types.
//
// The `workspace.oracle_quota` table (migration 103, renamed to oracle_quota in migration 182) holds
// per-workspace token accounting for the Nomik-hosted Oracle (Oracle persona) engine. One row per
// workspace, seeded on workspace-create by a DB trigger.
//
// status:
//   'ok'           — under soft cap, the Oracle answers freely
//   'warn'         — over soft cap (≥90%), WS8 fired the upsell notification
//   'hard_capped'  — over hard cap (2× soft), runtime-api returns 429 on next Oracle
//                    session-create; in-flight turns finish

export type OracleQuotaStatus = 'ok' | 'warn' | 'hard_capped';

export interface OracleQuotaRow {
  workspaceId: string;
  periodStart: Date;
  periodEnd: Date;
  tokensUsed: number;
  softCap: number;
  hardCap: number;
  lastWarningAt: Date | null;
  status: OracleQuotaStatus;
}

// API response shape — derives `status` from the raw row so callers don't
// re-implement the threshold logic. periodEnd doubles as the "resets on"
// date in the UI.
export interface OracleQuotaResponse {
  periodStart: string;
  periodEnd: string;
  tokensUsed: number;
  softCap: number;
  hardCap: number;
  status: OracleQuotaStatus;
}

export function computeStatus(row: { tokensUsed: number; softCap: number; hardCap: number }): OracleQuotaStatus {
  if (row.tokensUsed >= row.hardCap) return 'hard_capped';
  if (row.tokensUsed >= row.softCap) return 'warn';
  return 'ok';
}
