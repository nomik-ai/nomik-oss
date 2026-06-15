// PURE aggregation for the Analytics module (next-UX P6, the first PAID suite module). Reads CRM contact
// list items (the promoted tier + lifetime_value columns) and rolls them up by tier — no React, no I/O,
// unit-tested in analyticsView.test.ts. (A server-side aggregate is a follow-up; this rolls up the loaded
// page, which is honest for the SMB scale the suite targets.)

export interface TierBucket {
  tier: string
  count: number
  valueCents: number
}

export interface ContactAnalytics {
  total: number
  byTier: TierBucket[]
  totalValueCents: number
  avgValueCents: number
}

const TIER_ORDER = ['free', 'pro', 'enterprise']

export function aggregateContacts(items: ReadonlyArray<{ values: Record<string, unknown> }>): ContactAnalytics {
  const buckets = new Map<string, TierBucket>()
  let totalValue = 0
  for (const it of items) {
    const tier = String(it.values.tier ?? 'unknown')
    const cents = Number(it.values.lifetime_value ?? 0)
    const v = Number.isFinite(cents) ? cents : 0
    const b = buckets.get(tier) ?? { tier, count: 0, valueCents: 0 }
    b.count += 1
    b.valueCents += v
    buckets.set(tier, b)
    totalValue += v
  }
  const rank = (t: string) => { const i = TIER_ORDER.indexOf(t); return i === -1 ? TIER_ORDER.length : i }
  const byTier = [...buckets.values()].sort((a, b) => rank(a.tier) - rank(b.tier) || a.tier.localeCompare(b.tier))
  const total = items.length
  return {
    total,
    byTier,
    totalValueCents: totalValue,
    avgValueCents: total ? Math.round(totalValue / total) : 0,
  }
}

// Cents → grouped USD, localized per the viewer's locale (amount stays USD — only the number
// grouping/decimals localize). Mirrors the CRM cell formatter; kept local so analytics doesn't import
// the CRM page. `locale` defaults to 'en-US' so existing callers/tests are byte-for-byte unchanged.
export function formatUsd(cents: number, locale = 'en-US'): string {
  const usd = Number.isFinite(cents) ? cents / 100 : 0
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD' }).format(usd)
}

// A tier's share of the total contact count (0..1) — for the breakdown bars. Divide-by-zero safe.
export function tierShare(bucket: TierBucket, total: number): number {
  return total > 0 ? bucket.count / total : 0
}
