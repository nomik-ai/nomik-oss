// 🔵 DOMAIN LAYER — cost ledger repository contract.
//
// The TS interface for the WS3 cost ledger persistence. Consumers (CostModule,
// CapService) type their dependency as this interface;
// PostgresCostLedgerRepository is the concrete implementation. Pure — no pg /
// express imports. Per SERVICE-ARCHITECTURE-CANONICAL §7.

import type { CostEventInput, InsertResult, WorkspaceCostCap, CapWindow } from './types';

export interface CostLedgerRepository {
  insert(input: CostEventInput): Promise<InsertResult>;
  getUsageRollup(
    workspaceId: string,
    opts?: { from?: Date | null; to?: Date | null; groupBy?: 'agent' | 'model' | 'day' | null },
  ): Promise<{
    totals: { costUsd: number; tokensIn: number; tokensOut: number; rowCount: number };
    rows: Array<{ key: string; costUsd: number; tokensIn: number; tokensOut: number; rowCount: number }>;
  }>;
  // next-UX P3 — the FAST dashboard read: reads the pre-aggregated cost_rollup (NOT raw cost_event),
  // and adds a `goal` dimension (cost-by-goal over time). getUsageRollup stays the billing-exact path.
  // from/to bound bucket_day (a date range). rowCount aggregates turn_count (events per bucket).
  getRollup(
    workspaceId: string,
    opts?: { from?: Date | null; to?: Date | null; groupBy?: 'agent' | 'model' | 'day' | 'goal' | null },
  ): Promise<{
    totals: { costUsd: number; tokensIn: number; tokensOut: number; rowCount: number };
    rows: Array<{ key: string; costUsd: number; tokensIn: number; tokensOut: number; rowCount: number }>;
  }>;
  sumWindow(workspaceId: string, window: CapWindow): Promise<number>;
  listCaps(workspaceId: string): Promise<WorkspaceCostCap[]>;
}
