import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, CreditCard, Zap } from 'lucide-react'
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, PageHeader, Icon } from '@nomik/ui'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import { useFormatters } from '@/shared/intl'
import { billingApi, type Plan, type PlanId } from '../api/billingApi'
import { extractApiProblem } from '@/shared/api/extractError'

// WS9 — live billing page (cloud-only ee/ feature). Data sources:
//  • plans         GET /v1/billing/plans                       (PR1)
//  • subscription  GET /v1/workspaces/:id/billing/subscription (PR1)
//  • usage         GET /v1/workspaces/:id/billing/usage        (PR3 — reads WS3
//                                                              live; returns
//                                                              source:'unavailable'
//                                                              + zeros until WS3 ships)
//  • checkout/portal — PR2 (503 when STRIPE_SECRET_KEY is unset in dev).
//
// Per D2 the usage panel is DISPLAY-ONLY (we never bill inference under BYO-key).
//
// Renders BARE — the parent Manage settings area provides the chrome.

export function BillingPage() {
  const fmt = useFormatters()
  const currentWorkspace = useWorkspaceStore((s) => s.currentWorkspace)
  const workspaceId = currentWorkspace?.id ?? null
  const [busyPlan, setBusyPlan] = useState<PlanId | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const plansQuery = useQuery({
    queryKey: ['billing', 'plans'],
    queryFn: () => billingApi.listPlans(),
  })

  const subscriptionQuery = useQuery({
    queryKey: ['billing', 'subscription', workspaceId],
    queryFn: () => billingApi.getSubscription(workspaceId as string),
    enabled: !!workspaceId,
  })

  const usageQuery = useQuery({
    queryKey: ['billing', 'usage', workspaceId],
    queryFn: () => billingApi.getUsage(workspaceId as string),
    enabled: !!workspaceId,
  })

  const currentPlanId = subscriptionQuery.data?.subscription.planId ?? 'free'
  const plans: Plan[] = plansQuery.data?.plans ?? []
  const entitlements = subscriptionQuery.data?.entitlements
  const usage = usageQuery.data

  async function handleUpgrade(planId: PlanId) {
    if (!workspaceId) return
    setActionError(null)
    setBusyPlan(planId)
    try {
      const { checkoutUrl } = await billingApi.startCheckout(workspaceId, planId)
      window.location.href = checkoutUrl
    } catch (err: unknown) {
      const { status, type, detail } = extractApiProblem(err, 'Upgrade failed')
      // An existing subscriber changes plan IN PLACE through the portal (which prorates) — a fresh
      // checkout would open a second subscription (double-billing, DEEP-AUDIT-2026-06-15 §1.3).
      // Seamlessly redirect to the portal instead of surfacing an error.
      if (type === 'active-subscription-use-portal') { await handleManage(); return }
      setActionError(status === 503 ? 'Stripe is not yet configured on this server.' : detail)
    } finally {
      setBusyPlan(null)
    }
  }

  async function handleManage() {
    if (!workspaceId) return
    setActionError(null)
    try {
      const { portalUrl } = await billingApi.openPortal(workspaceId)
      window.location.href = portalUrl
    } catch (err: unknown) {
      const { status, detail } = extractApiProblem(err, 'Cannot open portal')
      setActionError(status === 503 ? 'Stripe is not yet configured on this server.' : detail)
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        icon={CreditCard}
        title="Billing"
        description={currentWorkspace ? `Workspace: ${currentWorkspace.name}` : 'Select a workspace.'}
      />

      {actionError && (
        <div className="rounded-md border border-destructive bg-destructive-tint p-3 text-sm text-destructive">
          {actionError}
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-lg">Usage</CardTitle>
          <CardDescription>
            Current plan: <span className="font-medium">{currentPlanId}</span>
            {entitlements?.maxAgents != null && (
              <> · Agent ceiling: {entitlements.maxAgents}</>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* Spend panel — display-only per D2 (we never bill inference under BYO-key). */}
          <div>
            <div className="flex justify-between text-sm mb-1">
              <span>Inference spend (your own provider)</span>
              <span className="text-muted-foreground">
                {fmt.number(usage?.costUsd ?? 0, { style: 'currency', currency: 'USD' })} · {fmt.number(usage?.tokens ?? 0)} tokens
              </span>
            </div>
            {usage?.source === 'unavailable' && (
              <p className="text-xs text-muted-foreground mt-1">
                Couldn’t load usage right now — refresh to try again.
              </p>
            )}
            {usage?.source === 'ws3' && usage.byModel.length > 0 && (
              <div className="mt-2 space-y-1 text-xs text-muted-foreground">
                {usage.byModel.map((m) => (
                  <div key={m.model} className="flex justify-between">
                    <span>{m.model}</span>
                    <span>{fmt.number(m.costUsd, { style: 'currency', currency: 'USD' })} · {fmt.number(m.tokens)} tk</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {plansQuery.isLoading && (
        <p className="text-sm text-muted-foreground">Loading plans…</p>
      )}

      {plans.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
          {plans.map((plan) => {
            const isCurrent = plan.id === currentPlanId
            const price = plan.amountCents === 0 && plan.id === 'enterprise'
              ? 'Custom'
              : fmt.number(plan.amountCents / 100, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })
            return (
              <Card key={plan.id} className={isCurrent ? 'border-primary' : ''}>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2">
                    {plan.id === 'pro' && <Icon icon={Zap} className="text-primary" />}
                    {plan.name}
                  </CardTitle>
                  <CardDescription>
                    <span className="text-2xl font-bold text-foreground">{price}</span>
                    {price !== 'Custom' && plan.amountCents > 0 && (
                      <span className="text-muted-foreground">/{plan.interval === 'month' ? 'mo' : 'yr'}</span>
                    )}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <ul className="space-y-2 text-sm">
                    <li className="flex items-center gap-2">
                      <Icon icon={Check} className="text-success" />
                      {plan.entitlements.maxAgents == null ? 'Unlimited agents' : `${plan.entitlements.maxAgents} agents`}
                    </li>
                    <li className="flex items-center gap-2">
                      <Icon icon={Check} className="text-success" />
                      {plan.entitlements.maxSeats == null ? 'Unlimited team members' : `${plan.entitlements.maxSeats} team members`}
                    </li>
                    {plan.entitlements.features.sso && (
                      <li className="flex items-center gap-2"><Icon icon={Check} className="text-success" />SSO / SAML</li>
                    )}
                    {plan.entitlements.features.audit && (
                      <li className="flex items-center gap-2"><Icon icon={Check} className="text-success" />Audit logs</li>
                    )}
                    {plan.entitlements.features.onPrem && (
                      <li className="flex items-center gap-2"><Icon icon={Check} className="text-success" />On-prem deployment</li>
                    )}
                  </ul>
                  {isCurrent ? (
                    <Button className="w-full" variant="outline" onClick={handleManage} disabled={!workspaceId}>
                      Manage subscription
                    </Button>
                  ) : (
                    <Button
                      variant="default"
                      className="w-full"
                      onClick={() => handleUpgrade(plan.id)}
                      disabled={!workspaceId || busyPlan === plan.id || !plan.stripePriceId}
                      title={!plan.stripePriceId ? 'Stripe price not yet configured for this plan' : undefined}
                    >
                      {busyPlan === plan.id ? 'Opening checkout…' : 'Upgrade'}
                    </Button>
                  )}
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}
    </div>
  )
}
