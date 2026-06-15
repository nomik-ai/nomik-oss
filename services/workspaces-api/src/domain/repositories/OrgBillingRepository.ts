// 🟢 DOMAIN LAYER — org-as-billing-parent (next-UX P6/P5). A promoted org carries a plan; its workspaces
// inherit the entitlements as a FLOOR — a workspace's effective entitlements = MAX(its own plan, its org's
// plan). `org_id` is metadata only (§176); the org-subscription table has NO RLS (an org spans workspaces),
// so reads are gated by the workspace-join fence (resolution) or org membership (the UI — Slice B).

import type { PlanEntitlements, PlanId, SubscriptionStatus } from './BillingRepository';

export interface OrgSubscription {
  readonly orgId: string;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly planId: PlanId;
  readonly status: SubscriptionStatus;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAt: Date | null;
}

export interface OrgBillingRepository {
  /** The org's subscription row, or null if it has none. */
  getOrgSubscription(orgId: string): Promise<OrgSubscription | null>;
  /** The plan a WORKSPACE inherits from its org (resolved workspace.org_id → org_subscription → plan),
   *  or null if the workspace has no org / the org's subscription isn't ACTIVE. The resolution JOINs
   *  through workspace.workspaces (FORCE RLS), so the per-workspace fence gates which org you can reach. */
  getOrgEntitlementsForWorkspace(workspaceId: string): Promise<{ planId: PlanId; entitlements: PlanEntitlements } | null>;
  /** Upsert the org's subscription (owner-gated at the controller / Stripe webhook — Slice B). */
  upsertOrgSubscription(input: {
    orgId: string;
    stripeCustomerId: string | null;
    stripeSubscriptionId: string | null;
    planId: PlanId;
    status: SubscriptionStatus;
    currentPeriodStart: Date | null;
    currentPeriodEnd: Date | null;
    cancelAt: Date | null;
  }): Promise<OrgSubscription>;
}
