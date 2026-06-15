import { useParams } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { BarChart3, Users, DollarSign, Gauge, type LucideIcon } from 'lucide-react'
import { Card, CardContent, EmptyState, Icon, PageHeader, Skeleton, StateBanner, cn } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { FeatureGate } from '@/features/suite/components/FeatureGate'
import { recordsApi } from '@/features/records/api/recordsApi'
import { useFormatters } from '@/shared/intl'
import { aggregateContacts, formatUsd, tierShare } from '../lib/analyticsView'

// next-UX P6 — Analytics, the first PAID suite module (ramped + entitlement-gated to pro/enterprise). A
// thin BI surface over the CRM records: contacts by tier + lifetime value. FeatureGate renders this only
// when the workspace is entitled — a free workspace gets the locked→upsell card instead ("the route still
// gates"). Pure aggregation in analyticsView; this is the shell + render.
export function AnalyticsPage() {
  const { wsId = '' } = useParams()
  return (
    <WorkspaceShell subpath="analytics">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader icon={BarChart3} title="Analytics" description="Your CRM at a glance — contacts by tier and total lifetime value." />
          <FeatureGate wsId={wsId} moduleId="analytics" name="Analytics">
            <AnalyticsDashboard wsId={wsId} />
          </FeatureGate>
        </div>
      </div>
    </WorkspaceShell>
  )
}

function AnalyticsDashboard({ wsId }: { wsId: string }) {
  const locale = useFormatters().ctx.locale
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['analytics-contacts', wsId] as const,
    // A 404 = CRM not set up yet (Analytics can be installed without enabling CRM first). Swallow it to
    // an empty page so we fall through to the friendly empty state — a real error (500/network) still
    // throws → the error banner.
    queryFn: () =>
      recordsApi.listRecords(wsId, 'contact', { limit: 200 }).catch((err: any) => {
        if (err?.response?.status === 404) return { items: [], nextCursor: null }
        throw err
      }),
    enabled: !!wsId,
    retry: false,
  })
  const a = aggregateContacts(data?.items ?? [])

  if (isLoading) {
    return (
      <div className="mt-6 space-y-6" aria-busy="true" aria-label="Loading analytics">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {[0, 1, 2].map((i) => <Skeleton key={i} variant="block" className="h-16 w-full" />)}
        </div>
        <Skeleton variant="block" className="h-40 w-full" />
      </div>
    )
  }
  if (isError) {
    return (
      <StateBanner
        className="mt-8"
        tone="error"
        title="Couldn’t load analytics"
        body="Something went wrong reading your contacts."
        action={{ label: 'Retry', onClick: () => { void refetch() } }}
      />
    )
  }
  if (a.total === 0) {
    return (
      <EmptyState
        className="mt-8"
        icon={BarChart3}
        title="Nothing to chart yet"
        description="Add contacts in CRM and they’ll roll up here — by tier and lifetime value."
      />
    )
  }

  return (
    <>
      <div className="mt-6 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Stat icon={Users} label="Contacts" value={String(a.total)} />
        <Stat icon={DollarSign} label="Lifetime value" value={formatUsd(a.totalValueCents, locale)} />
        <Stat icon={Gauge} label="Avg / contact" value={formatUsd(a.avgValueCents, locale)} />
      </div>

      <h2 className="mt-8 mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Contacts by tier</h2>
      <Card>
        <CardContent className="p-0">
          <ul className="divide-y divide-border">
            {a.byTier.map((b) => (
              <li key={b.tier} className="relative px-4 py-3">
                <div className="absolute inset-y-0 left-0 bg-primary/5" style={{ width: `${Math.round(tierShare(b, a.total) * 100)}%` }} aria-hidden />
                <div className="relative flex items-center justify-between gap-3">
                  <p className="min-w-0 flex-1 truncate text-sm font-medium capitalize">{b.tier}</p>
                  <p className="shrink-0 text-code-xs text-muted-foreground tabular-nums">{b.count} · {formatUsd(b.valueCents, locale)}</p>
                  <p className="w-10 shrink-0 text-right text-sm font-semibold tabular-nums">{Math.round(tierShare(b, a.total) * 100)}%</p>
                </div>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </>
  )
}

function Stat({ icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
          <Icon icon={icon} size="xs" /> {label}
        </div>
        <p className={cn('mt-1 text-lg font-semibold tabular-nums')}>{value}</p>
      </CardContent>
    </Card>
  )
}
