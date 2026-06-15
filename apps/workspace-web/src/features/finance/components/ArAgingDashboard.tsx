// 🔴 AR-aging dashboard (INVOICING-ENGINE-SPEC P5) — outstanding + overdue + a 5-bucket aging bar per
// currency, computed server-side (one query, no client N+1). Hidden when nothing is outstanding. Refreshes
// on finalize/payment via the ['invoice-aging', wsId] invalidation in useInvoicing.

import { Landmark } from 'lucide-react'
import { Card, CardContent, Dot, Icon } from '@nomik/ui'
import { useFormatters } from '@/shared/intl'
import { useInvoiceAging } from '../hooks/useInvoicing'
import type { AgingSummary } from '../api/invoicingApi'

export function ArAgingDashboard({ wsId }: { wsId: string }) {
  const { data: aging = [] } = useInvoiceAging(wsId)
  const open = aging.filter((a) => a.outstanding > 0)
  if (open.length === 0) return null
  return (
    <div className="mt-6 grid gap-4 sm:grid-cols-2">
      {open.map((s) => <AgingCard key={s.currency} s={s} />)}
    </div>
  )
}

function AgingCard({ s }: { s: AgingSummary }) {
  const fmt = useFormatters()
  const buckets = [
    { key: 'current', label: 'Current', v: s.current, cls: 'bg-primary' },
    { key: 'd1_30', label: '1–30', v: s.d1_30, cls: 'bg-signature/60' },
    { key: 'd31_60', label: '31–60', v: s.d31_60, cls: 'bg-signature' },
    { key: 'd61_90', label: '61–90', v: s.d61_90, cls: 'bg-destructive/70' },
    { key: 'd90_plus', label: '90+', v: s.d90_plus, cls: 'bg-destructive' },
  ]
  const pct = (v: number) => (s.outstanding > 0 ? `${(v / s.outstanding) * 100}%` : '0%')
  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Icon icon={Landmark} size="sm" className="text-muted-foreground" />
            <span className="text-sm font-semibold">Accounts receivable</span>
          </div>
          <span className="text-label-xs text-muted-foreground">{s.currency} · {s.openCount} open</span>
        </div>
        <div className="mt-3 flex items-end justify-between">
          <div>
            <p className="text-label-xs text-muted-foreground">Outstanding</p>
            <p className="text-2xl font-semibold tabular-nums">{fmt.currencyMinor(s.outstanding, s.currency)}</p>
          </div>
          {s.overdue > 0 && (
            <div className="text-right">
              <p className="text-label-xs text-muted-foreground">Overdue</p>
              <p className="text-lg font-semibold tabular-nums text-destructive">{fmt.currencyMinor(s.overdue, s.currency)}</p>
            </div>
          )}
        </div>
        <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-muted" role="img" aria-label="Aging distribution">
          {buckets.filter((b) => b.v > 0).map((b) => <div key={b.key} className={b.cls} style={{ width: pct(b.v) }} />)}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {buckets.map((b) => (
            <span key={b.key} className="flex items-center gap-1 text-code-xs text-muted-foreground">
              <Dot size="md" className={b.cls} />{b.label} {fmt.currencyMinor(b.v, s.currency)}
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  )
}
