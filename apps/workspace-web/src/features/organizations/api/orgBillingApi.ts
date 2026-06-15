// org-as-billing-parent — the org billing endpoints live on workspaces-api (where billing.* is), so this
// uses workspaceApiClient (NOT the accounts-api authApiClient the rest of organizationsApi uses).

import { workspaceApiClient } from '@/shared/api/client'
import type { OrgBilling } from './types'

const unwrap = (res: { data?: unknown }): any => (res.data as any)?.data ?? res.data

export const orgBillingApi = {
  // The org's plan + subscription + catalog (member-gated server-side; non-member → 404).
  get: async (orgId: string): Promise<OrgBilling> =>
    unwrap(await workspaceApiClient.get(`/v1/organizations/${encodeURIComponent(orgId)}/billing`)),

  // Owner-only. Returns a Stripe Checkout URL to redirect to; the server 503s if Stripe isn't configured.
  checkout: async (orgId: string, planId: string): Promise<{ checkoutUrl: string }> =>
    unwrap(await workspaceApiClient.post(`/v1/organizations/${encodeURIComponent(orgId)}/billing/checkout`, { planId })),

  // Owner-only. Returns a Stripe Billing Portal URL (cancel/downgrade the org plan); 409 if never subscribed.
  portal: async (orgId: string): Promise<{ portalUrl: string }> =>
    unwrap(await workspaceApiClient.post(`/v1/organizations/${encodeURIComponent(orgId)}/billing/portal`, {})),
}
