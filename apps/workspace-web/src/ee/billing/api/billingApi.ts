// 🔴 PRESENTATION LAYER - WS9 billing API client (workspace-web ee/ side).
//
// Reads (PR1+PR3) and writes (PR2 checkout/portal). Workspace-scoped endpoints
// take a workspaceId. Envelope { success, data, metadata } from the workspaces-api
// ApiResponse pattern.

import { workspaceApiClient } from '@/shared/api/client'

export type PlanId = 'free' | 'pro' | 'enterprise' | 'business'
export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'incomplete'

export interface PlanEntitlements {
  maxAgents: number | null
  maxWorkspaces: number | null
  maxSeats: number | null
  includedUsageUsd: number | null
  // next-UX P6: suite module entitlement keys ride alongside the platform features (absent = not entitled).
  features: { sso: boolean; audit: boolean; onPrem: boolean; crm?: boolean; finance?: boolean; support?: boolean; analytics?: boolean }
}

export interface Plan {
  id: PlanId
  name: string
  stripePriceId: string | null
  amountCents: number
  interval: 'month' | 'year'
  entitlements: PlanEntitlements
}

export interface SubscriptionSummary {
  status: SubscriptionStatus
  planId: PlanId
  periodEnd: string | null
  cancelAt: string | null
}

export interface UsageSnapshot {
  source: 'ws3' | 'unavailable'
  costUsd: number
  tokens: number
  byModel: ReadonlyArray<{ model: string; costUsd: number; tokens: number }>
  period: { from: string; to: string } | null
}

export const billingApi = {
  listPlans: async (): Promise<{ plans: Plan[] }> => {
    const response = await workspaceApiClient.get('/v1/billing/plans')
    return response.data.data
  },

  getSubscription: async (workspaceId: string): Promise<{
    subscription: SubscriptionSummary
    plan: { id: PlanId; name: string; amountCents: number; interval: string }
    entitlements: PlanEntitlements
  }> => {
    const response = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}/billing/subscription`)
    return response.data.data
  },

  getUsage: async (workspaceId: string, period?: string): Promise<UsageSnapshot> => {
    const query = period ? `?period=${encodeURIComponent(period)}` : ''
    const response = await workspaceApiClient.get(`/v1/workspaces/${workspaceId}/billing/usage${query}`)
    return response.data.data
  },

  startCheckout: async (workspaceId: string, planId: PlanId): Promise<{ checkoutUrl: string }> => {
    const response = await workspaceApiClient.post(`/v1/workspaces/${workspaceId}/billing/checkout`, { planId })
    return response.data.data
  },

  openPortal: async (workspaceId: string): Promise<{ portalUrl: string }> => {
    const response = await workspaceApiClient.post(`/v1/workspaces/${workspaceId}/billing/portal`, {})
    return response.data.data
  },
}
