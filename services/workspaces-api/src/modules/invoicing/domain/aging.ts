// 🟢 DOMAIN LAYER — INVOICING ENGINE P5: AR-aging buckets (INVOICING-ENGINE-SPEC P5).
//
// Pure bucketing over (due_date, asOf). The repository computes each OPEN invoice's balance, buckets it
// here, and aggregates PER CURRENCY (you can't sum EUR + USD). Open = not draft/paid/void; a positive
// balance past its due date is overdue (status 'overdue' is a P4 sweep concern — aging derives it from
// the date so the dashboard is correct without one).

export type AgingKey = 'current' | 'd1_30' | 'd31_60' | 'd61_90' | 'd90_plus';

/** Whole days the invoice is past due as of `asOf` (negative/0 = not yet due). Both are ISO YYYY-MM-DD. */
export function daysPastDue(dueDate: string | null, asOf: string): number {
  if (!dueDate) return 0;
  const due = Date.parse(`${dueDate}T00:00:00.000Z`);
  const now = Date.parse(`${asOf}T00:00:00.000Z`);
  if (!Number.isFinite(due) || !Number.isFinite(now)) return 0;
  return Math.floor((now - due) / 86_400_000);
}

export function agingBucket(dueDate: string | null, asOf: string): AgingKey {
  const d = daysPastDue(dueDate, asOf);
  if (d <= 0) return 'current';
  if (d <= 30) return 'd1_30';
  if (d <= 60) return 'd31_60';
  if (d <= 90) return 'd61_90';
  return 'd90_plus';
}

/** Per-currency AR-aging summary (minor units). */
export interface AgingSummary {
  currency: string;
  current: number;
  d1_30: number;
  d31_60: number;
  d61_90: number;
  d90_plus: number;
  /** Total open balance (sum of all buckets). */
  outstanding: number;
  /** Open balance that is past due (everything but `current`). */
  overdue: number;
  openCount: number;
}

export function emptyAging(currency: string): AgingSummary {
  return { currency, current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, outstanding: 0, overdue: 0, openCount: 0 };
}

/** Fold one open invoice's balance into a per-currency summary map (mutates + returns it). */
export function foldAging(
  acc: Map<string, AgingSummary>, currency: string, balanceMinor: number, dueDate: string | null, asOf: string,
): Map<string, AgingSummary> {
  if (balanceMinor <= 0) return acc;
  const s = acc.get(currency) ?? emptyAging(currency);
  const key = agingBucket(dueDate, asOf);
  s[key] += balanceMinor;
  s.outstanding += balanceMinor;
  if (key !== 'current') s.overdue += balanceMinor;
  s.openCount += 1;
  acc.set(currency, s);
  return acc;
}
