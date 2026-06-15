// 🟢 DOMAIN LAYER — WS9 billing repository contract.
//
// Pure interface + the catalog/subscription shapes. The Postgres implementation
// lives in infrastructure/repositories/PostgresBillingRepository.ts (catalog,
// subscriptions, Stripe webhook idempotency).

export type PlanId = 'free' | 'pro' | 'enterprise' | 'business';

/** Plan ordering (cheapest → richest): free < pro < business < enterprise. Used by org→workspace plan
 *  inheritance (`entitlementMath.higherPlan` — the org plan is a floor; the effective plan is the
 *  higher-ranked of the two). The suite resolver keeps a parallel string-keyed copy for its upsell. */
export const PLAN_RANK: Record<PlanId, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

/**
 * The plan every NEW account/workspace is materialized at on first entitlement
 * read (when no billing.subscription row exists yet).
 *
 * 2026-06-13 — PAYWALL REMOVED (operator decision): the product ships with all
 * features unlocked, so a brand-new workspace's implicit subscription is
 * `enterprise` (unlimited limits + every platform feature + every suite module)
 * rather than `free`. This single constant is the source of the no-paywall
 * default for FUTURE signups; pre-existing accounts were comped to enterprise
 * via the audited backoffice s2s set-plan path
 * (scripts/deploy/comp-all-accounts-enterprise.mjs).
 *
 * Both EntitlementService (features) and the platform `loadQuota` gate (quotas)
 * resolve off the materialized subscription, so this one value drives feature
 * entitlements, quota ceilings, and suite-module gating uniformly. To
 * re-introduce a paywall, set this back to 'free' and re-tier accounts as
 * desired.
 */
export const DEFAULT_PLAN_ID: PlanId = 'enterprise';

export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'incomplete';

export interface PlanEntitlements {
  readonly maxAgents: number | null;
  readonly maxWorkspaces: number | null;
  readonly maxSeats: number | null;
  readonly includedUsageUsd: number | null;
  readonly features: {
    readonly sso: boolean;
    readonly audit: boolean;
    readonly onPrem: boolean;
    // next-UX P6 — suite module entitlements (the suite resolver reads features[<moduleId>]). Optional:
    // an absent key = not entitled (the resolver's safe default → LOCKED for a ramped, non-free module).
    readonly crm?: boolean;
    readonly finance?: boolean;
    readonly support?: boolean;
    readonly analytics?: boolean;
  };
}

export interface Plan {
  readonly id: PlanId;
  readonly name: string;
  readonly stripePriceId: string | null;
  readonly amountCents: number;
  readonly interval: 'month' | 'year';
  readonly entitlements: PlanEntitlements;
}

export interface Subscription {
  readonly id: string;
  readonly workspaceId: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly planId: PlanId;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAt: Date | null;
}

export interface BillingRepository {
  syncStripePriceIdsFromEnv(env?: NodeJS.ProcessEnv): Promise<{
    updated: Array<{ planId: PlanId; priceId: string }>;
  }>;
  listPlans(): Promise<Plan[]>;
  getPlan(planId: PlanId): Promise<Plan | null>;
  getSubscriptionByWorkspace(workspaceId: string): Promise<Subscription | null>;
  getOrCreateDefaultSubscription(workspaceId: string): Promise<Subscription>;
  upsertSubscription(input: {
    workspaceId: string;
    stripeCustomerId: string;
    stripeSubscriptionId: string;
    planId: PlanId;
    status: SubscriptionStatus;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    cancelAt: Date | null;
  }): Promise<Subscription>;
  hasStripeEvent(eventId: string): Promise<boolean>;
  recordStripeEvent(eventId: string, eventType: string): Promise<boolean>;
  getWorkspaceStripeCustomerId(workspaceId: string): Promise<string | null>;
}
