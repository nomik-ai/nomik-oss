import { useMutation, useQuery } from '@tanstack/react-query'
import { orgBillingApi } from '../api/orgBillingApi'

// The org's plan + catalog (org-as-billing-parent). The org plan is a floor every workspace inherits.
export const useOrgBilling = (orgId: string) =>
  useQuery({ queryKey: ['org-billing', orgId] as const, queryFn: () => orgBillingApi.get(orgId), enabled: !!orgId, retry: false })

// Owner-only: start a Stripe Checkout for the org's plan; the caller redirects to the returned URL.
export const useOrgCheckout = (orgId: string) =>
  useMutation({ mutationFn: (planId: string) => orgBillingApi.checkout(orgId, planId) })

// Owner-only: open the Stripe Billing Portal (cancel/downgrade the org plan); the caller redirects.
export const useOrgPortal = (orgId: string) =>
  useMutation({ mutationFn: () => orgBillingApi.portal(orgId) })
