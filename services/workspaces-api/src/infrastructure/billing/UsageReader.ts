// 🟡 INFRASTRUCTURE LAYER - WS9 PR3: UsageReader (cost-ledger snapshot for the billing page).
//
// Reads the in-process WS3 cost ledger (modules/cost — the workspace.cost_event table) to populate
// the billing-page spend panel. Per D2 (LOCKED) usage is DISPLAY-ONLY — never used to bill the
// customer; WS3 records provider cost (cost_usd) for BYO-key inference and WS9 shows it for
// transparency.
//
// This previously read WS3 over HTTP at peers.ws3ApiUrl — but WS3 is NOT a separate service: the cost
// ledger lives in THIS process (CostModule), the peer URL is unset by default, AND the HTTP contract
// it expected (`data.costUsd`) didn't even match CostController's actual response (`data.usage.{totals,
// rows}`). So the panel always rendered zeros + source:'unavailable' while the real data sat one
// in-process call away (DEEP-AUDIT-2026-06-15 §2.4). It now queries the ledger repo directly. NEVER
// throws — usage is display-only; a read failure degrades to source:'unavailable'.

import type { Logger } from 'winston';

export interface UsageSnapshot {
  // 'ws3' = real data from the WS3 cost ledger (in-process); 'unavailable' = the read failed.
  readonly source: 'ws3' | 'unavailable';
  readonly costUsd: number;
  readonly tokens: number;
  readonly byModel: ReadonlyArray<{ model: string; costUsd: number; tokens: number }>;
  readonly period: { from: string; to: string } | null;
}

// The slice of the cost-ledger repository the billing usage panel needs (modules/cost
// PostgresCostLedgerRepository.getUsageRollup). Kept minimal so billing infra doesn't depend
// on the cost module's full surface.
export interface CostUsageRollupSource {
  getUsageRollup(
    workspaceId: string,
    opts: { from?: Date | null; to?: Date | null; groupBy?: 'agent' | 'model' | 'day' | null },
  ): Promise<{
    totals: { costUsd: number; tokensIn: number; tokensOut: number; rowCount: number };
    rows: Array<{ key: string; costUsd: number; tokensIn: number; tokensOut: number; rowCount: number }>;
  }>;
}

export class UsageReader {
  constructor(
    private readonly logger: Logger,
    private readonly ledger: CostUsageRollupSource,
  ) {}

  // Read usage for a workspace from the in-process cost ledger, grouped by model for the billing
  // breakdown. `period` (optional ISO date) bounds the window from that instant to now; absent →
  // all-time. Returns source:'unavailable' (never throws) on a read failure.
  async getUsage(workspaceId: string, period?: string): Promise<UsageSnapshot> {
    const from = period ? safeDate(period) : null;
    try {
      const rollup = await this.ledger.getUsageRollup(workspaceId, { from, to: null, groupBy: 'model' });
      return {
        source: 'ws3',
        costUsd: rollup.totals.costUsd,
        tokens: rollup.totals.tokensIn + rollup.totals.tokensOut,
        byModel: rollup.rows.map((r) => ({
          model: r.key ?? 'unknown',
          costUsd: r.costUsd,
          tokens: r.tokensIn + r.tokensOut,
        })),
        period: from ? { from: from.toISOString(), to: new Date().toISOString() } : null,
      };
    } catch (err) {
      this.logger.warn('cost-ledger usage read failed; returning empty snapshot', {
        error: err instanceof Error ? err.message : String(err),
        workspaceId,
      });
      return emptySnapshot('unavailable');
    }
  }
}

function safeDate(s: string): Date | null {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}

function emptySnapshot(source: 'unavailable'): UsageSnapshot {
  return { source, costUsd: 0, tokens: 0, byModel: [], period: null };
}
