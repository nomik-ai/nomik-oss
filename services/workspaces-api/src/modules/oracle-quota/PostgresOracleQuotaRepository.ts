// 🟡 INFRASTRUCTURE LAYER — per-workspace Oracle quota repo.
//
// Backs workspace.oracle_quota (migration 103, renamed to oracle_quota in migration 182). One row per
// workspace, seeded by the DB trigger on workspace-create. The read path (findCurrent) backs the operator
// quota route; the write methods are the repo contract proven by the oracle-quota acceptance test
// (`pnpm --filter @nomik/platform run test:oracle-quota` — seed/RLS/increment/upgrade/reset). The PROD
// write-path callers (a cost-recorded subscriber, WS9 plan-tier-sync, a monthly reset) are not yet wired.
//
// RLS-scoped — workspaceContext must be bound before any method runs. Cross-
// tenant ids return null/undefined (FORCE RLS).

import { Database } from '@nomik/platform';
import type { OracleQuotaRow } from './types';
import { computeStatus } from './types';
import type { OracleQuotaRepository } from './OracleQuotaRepository';

interface OracleQuotaDbRow {
  workspace_id: string;
  period_start: string;
  period_end: string;
  tokens_used: string; // BIGINT comes back as a string from node-pg
  soft_cap: string;
  hard_cap: string;
  last_warning_at: string | null;
}

function toRow(r: OracleQuotaDbRow): OracleQuotaRow {
  const tokensUsed = Number(r.tokens_used);
  const softCap = Number(r.soft_cap);
  const hardCap = Number(r.hard_cap);
  return {
    workspaceId: r.workspace_id,
    periodStart: new Date(r.period_start),
    periodEnd: new Date(r.period_end),
    tokensUsed,
    softCap,
    hardCap,
    lastWarningAt: r.last_warning_at ? new Date(r.last_warning_at) : null,
    status: computeStatus({ tokensUsed, softCap, hardCap }),
  };
}

const SELECT_COLS = `workspace_id, period_start, period_end, tokens_used,
                     soft_cap, hard_cap, last_warning_at`;

export class PostgresOracleQuotaRepository implements OracleQuotaRepository {
  constructor(private readonly db: Database) {}

  /** Fetch the current period's row for the request's workspace. The DB
   *  trigger guarantees a row exists for every workspace; explicit WHERE
   *  mirrors RLS (RLS is the floor, this is the wall). */
  async findCurrent(): Promise<OracleQuotaRow | null> {
    const r = await this.db.query<OracleQuotaDbRow>(
      `SELECT ${SELECT_COLS} FROM workspace.oracle_quota
        WHERE workspace_id::text = current_setting('app.current_workspace', true)
        LIMIT 1`,
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** Increment tokens_used by `delta`; returns the post-update row so the caller
   *  can detect a soft/hard-cap crossing. Atomic update; the row is guaranteed to
   *  exist (DB trigger). */
  async incrementTokens(delta: number): Promise<OracleQuotaRow | null> {
    if (delta <= 0) return this.findCurrent();
    const r = await this.db.query<OracleQuotaDbRow>(
      `UPDATE workspace.oracle_quota
          SET tokens_used = tokens_used + $1::BIGINT
        WHERE workspace_id::text = current_setting('app.current_workspace', true)
        RETURNING ${SELECT_COLS}`,
      [delta],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** Mark the soft-cap warning as fired for the current period (one-warning-per-period idempotency). */
  async markWarningSent(): Promise<OracleQuotaRow | null> {
    const r = await this.db.query<OracleQuotaDbRow>(
      `UPDATE workspace.oracle_quota
          SET last_warning_at = now()
        WHERE workspace_id::text = current_setting('app.current_workspace', true)
        RETURNING ${SELECT_COLS}`,
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** Update soft + hard caps without resetting tokens_used (D60: upgrade preserves existing usage). */
  async updateCaps(opts: { softCap: number; hardCap: number }): Promise<OracleQuotaRow | null> {
    if (opts.softCap <= 0 || opts.hardCap < opts.softCap) {
      throw new Error(`invalid caps: soft=${opts.softCap}, hard=${opts.hardCap}`);
    }
    const r = await this.db.query<OracleQuotaDbRow>(
      `UPDATE workspace.oracle_quota
          SET soft_cap = $1::BIGINT, hard_cap = $2::BIGINT
        WHERE workspace_id::text = current_setting('app.current_workspace', true)
        RETURNING ${SELECT_COLS}`,
      [opts.softCap, opts.hardCap],
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }

  /** Reset the period — zero tokens, rotate dates, clear the warning flag. */
  async resetPeriod(): Promise<OracleQuotaRow | null> {
    const r = await this.db.query<OracleQuotaDbRow>(
      `UPDATE workspace.oracle_quota
          SET tokens_used = 0,
              period_start = now(),
              period_end = now() + INTERVAL '1 month',
              last_warning_at = NULL
        WHERE workspace_id::text = current_setting('app.current_workspace', true)
        RETURNING ${SELECT_COLS}`,
    );
    return r.rows[0] ? toRow(r.rows[0]) : null;
  }
}
