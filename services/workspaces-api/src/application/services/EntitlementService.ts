// 🟢 APPLICATION LAYER - WS9 EntitlementService.
//
// The authority other services consult before a gated create (agent/workspace/seat).
// Resolves a workspace's effective entitlements by joining the persisted subscription
// (billing.subscription → billing.plan) with the workspace's quota_tier (workspace.workspaces).
//
// Source-of-truth split (LOCKED for the WS10 contract per spec §End-of-spec):
//   - source: 'stripe'  — SaaS path. plan_id is set by webhook from Stripe.
//   - source: 'license' — on-prem (WS10). Will read a license file in place of
//     billing.subscription; the same return shape.
// PR1 only implements 'stripe' (= "everyone gets the default plan, DEFAULT_PLAN_ID,
// if no subscription row exists"). The interface accepts the source today so
// callers/tests can pin it.

import type { Logger } from 'winston';
import type {
  BillingRepository,
  Plan,
  PlanEntitlements,
  PlanId,
  Subscription,
} from '../../domain/repositories/BillingRepository';
import type { OrgBillingRepository } from '../../domain/repositories/OrgBillingRepository';
import { maxEntitlements, higherPlan } from './entitlementMath';

export interface EntitlementsResolved {
  readonly source: 'stripe' | 'license';
  readonly planId: PlanId;
  readonly status: Subscription['status'];
  readonly entitlements: PlanEntitlements;
}

export class EntitlementService {
  constructor(
    private readonly billing: BillingRepository,
    private readonly logger: Logger,
    // org-as-billing-parent: a workspace's effective entitlements = MAX(its own plan, its org's plan). The
    // org plan is a FLOOR covering every workspace; a workspace can still upgrade further.
    private readonly orgBilling: OrgBillingRepository,
    private readonly source: 'stripe' | 'license' = 'stripe'
  ) {}

  // Resolve a workspace's effective entitlements. Materializes a default
  // subscription row the first time a workspace asks (keeps the read
  // always-answers + makes the data model uniform for analytics).
  async getEntitlements(workspaceId: string): Promise<EntitlementsResolved> {
    const subscription = await this.billing.getOrCreateDefaultSubscription(workspaceId);
    let plan = await this.billing.getPlan(subscription.planId);
    if (!plan) {
      // Catalog drift — a workspace points at a plan that's been removed. Fall back to Free so the
      // workspace is never silently locked out.
      this.logger.warn('Plan not found for subscription; falling back to free', { workspaceId, planId: subscription.planId });
      plan = await this.billing.getPlan('free');
      if (!plan) throw new Error('billing catalog is missing the Free plan (run migrate)');
    }
    let planId: PlanId = plan.id;
    let entitlements = plan.entitlements;
    // Org FLOOR (MAX inheritance): merge the workspace's org plan in — a feature is granted if the
    // workspace's OWN plan or its org's plan grants it; the effective plan is the higher-ranked of the two.
    const orgEnt = await this.orgBilling.getOrgEntitlementsForWorkspace(workspaceId);
    if (orgEnt) {
      entitlements = maxEntitlements(entitlements, orgEnt.entitlements);
      planId = higherPlan(planId, orgEnt.planId);
    }
    return { source: this.source, planId, status: subscription.status, entitlements };
  }

  // The public plan catalog (no workspace scope) — the suite uses it to name the plan a locked module
  // unlocks with ("Included in Pro"). A thin pass-through to the billing repo.
  async listPlans(): Promise<Plan[]> {
    return this.billing.listPlans();
  }

  // Combined read for the /api/billing/subscription endpoint — the subscription
  // row plus the resolved entitlements in one hop (saves the UI a round-trip).
  async getSubscriptionWithEntitlements(workspaceId: string): Promise<{
    subscription: Subscription;
    plan: Plan;
    entitlements: PlanEntitlements;
  }> {
    const subscription = await this.billing.getOrCreateDefaultSubscription(workspaceId);
    const plan = (await this.billing.getPlan(subscription.planId)) ??
      (await this.billing.getPlan('free'));
    if (!plan) {
      throw new Error('billing catalog is empty (run migrate)');
    }
    // The subscription row is the workspace's OWN; the entitlements reflect the org FLOOR so the billing UI
    // shows the workspace's real (inherited) access.
    let entitlements = plan.entitlements;
    const orgEnt = await this.orgBilling.getOrgEntitlementsForWorkspace(workspaceId);
    if (orgEnt) entitlements = maxEntitlements(entitlements, orgEnt.entitlements);
    return { subscription, plan, entitlements };
  }
}
