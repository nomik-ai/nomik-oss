// 🟢 DOMAIN LAYER — Oracle quota persistence contract (W9 repo-interface extraction).
//
// `PostgresOracleQuotaRepository` (infrastructure) implements it; the
// OracleQuotaController types its dependency as THIS interface. Flat module —
// the interface sits next to the impl. Pure TS — no pg.

import type { OracleQuotaRow } from './types';

export interface OracleQuotaRepository {
  /** Current period's row for the request's workspace. */
  findCurrent(): Promise<OracleQuotaRow | null>;
  /** Increment tokens_used by `delta`; returns the post-update row. */
  incrementTokens(delta: number): Promise<OracleQuotaRow | null>;
  /** Mark the soft-cap warning as fired for the current period. */
  markWarningSent(): Promise<OracleQuotaRow | null>;
  /** Update soft + hard caps without resetting tokens_used. */
  updateCaps(opts: { softCap: number; hardCap: number }): Promise<OracleQuotaRow | null>;
  /** Reset the period — zero tokens, rotate dates, clear the warning flag. */
  resetPeriod(): Promise<OracleQuotaRow | null>;
}
