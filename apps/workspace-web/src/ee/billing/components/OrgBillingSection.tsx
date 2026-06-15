// ⛔ CLOUD-ONLY (ee/) — the organization plan + upgrade path (org-as-billing-parent).
//
// Lives in ee/ so it (and the org-billing hooks/API it pulls in — the billing/checkout
// + billing/portal endpoints) tree-shake out of the OSS bundle. OrgDetailPage lazy-loads
// this behind a static `import.meta.env.VITE_EDITION !== 'oss'` gate; under OSS the import
// is dead-code-eliminated by Vite, so no billing surface ships. The org roster/cost roll-up
// in OrgDetailPage itself is edition-neutral and stays in core.
import { Button, Card, CardContent, Skeleton, StateBanner } from '@nomik/ui'
import { toast } from 'sonner'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useOrgBilling, useOrgCheckout, useOrgPortal } from '@/features/organizations/hooks/useOrgBilling'

// org-as-billing-parent (Slice B): the org's plan + the owner's upgrade path. The org plan is a FLOOR —
// every workspace in the org inherits it (a workspace can still hold a higher plan of its own).
export function OrgBillingSection({ orgId }: { orgId: string }) {
  const { data, isLoading, isError, refetch } = useOrgBilling(orgId)
  const checkout = useOrgCheckout(orgId)
  const portal = useOrgPortal(orgId)

  if (isLoading) return <Skeleton variant="block" className="h-20 w-full" />
  if (isError || !data) {
    return <StateBanner tone="error" title="Couldn’t load the organization plan" body="Something went wrong fetching billing for this org." action={{ label: 'Retry', onClick: () => { void refetch() } }} />
  }
  const isOwner = data.role === 'owner'
  const currentPlanId = data.subscription?.planId ?? 'free'
  const hasActiveSub = !!data.subscription && data.subscription.status === 'active' && currentPlanId !== 'free'
  const startCheckout = (planId: string) => checkout.mutate(planId, {
    onSuccess: ({ checkoutUrl }) => { window.location.assign(checkoutUrl) },
    // The server 503s when Stripe isn't configured (dev) — surfaced as the error toast.
    onError: (err) => toast.error('Couldn’t start checkout', { description: extractApiErrorMessage(err) }),
  })
  const openPortal = () => portal.mutate(undefined, {
    onSuccess: ({ portalUrl }) => { window.location.assign(portalUrl) },
    onError: (err) => toast.error('Couldn’t open billing portal', { description: extractApiErrorMessage(err) }),
  })

  return (
    <section>
      <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Organization plan</h2>
      <Card>
        <CardContent className="space-y-3 p-4">
          <p className="text-sm">
            On <span className="font-semibold">{data.plan.name}</span> — it covers every workspace in this organization. A workspace can still hold a higher plan of its own.
          </p>
          {isOwner ? (
            <div className="flex flex-wrap gap-2">
              {data.plans.filter((p) => p.id !== 'free').map((p) => {
                const isCurrent = p.id === currentPlanId
                return (
                  <Button
                    key={p.id}
                    size="sm"
                    variant={isCurrent ? 'default' : 'outline'}
                    disabled={isCurrent || !p.stripePriceId || checkout.isPending}
                    onClick={() => startCheckout(p.id)}
                  >
                    {isCurrent ? `${p.name} · current` : `Upgrade to ${p.name}`}
                  </Button>
                )
              })}
              {hasActiveSub && (
                <Button size="sm" variant="ghost" disabled={portal.isPending} onClick={openPortal}>
                  Manage subscription
                </Button>
              )}
            </div>
          ) : (
            <p className="text-code-xs text-muted-foreground">Only an owner can change the organization plan.</p>
          )}
        </CardContent>
      </Card>
    </section>
  )
}
