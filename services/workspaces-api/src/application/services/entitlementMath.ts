// 🟢 APPLICATION LAYER — pure plan-math for org→workspace entitlement inheritance (org-as-billing-parent).
// A workspace's effective entitlements = MAX(its own plan, its org's plan): the org plan is a FLOOR.

import type { PlanEntitlements, PlanId } from '../../domain/repositories/BillingRepository';
import { PLAN_RANK } from '../../domain/repositories/BillingRepository';

// null = unlimited → it wins the MAX (an unlimited limit is the highest ceiling there is).
const maxLimit = (a: number | null, b: number | null): number | null =>
  a === null || b === null ? null : Math.max(a, b);

/** MAX-merge two plans' entitlements: a feature is granted if EITHER plan grants it; a numeric limit is the
 *  higher of the two (null/unlimited wins). The basis of the org-plan FLOOR. Commutative + idempotent. */
export function maxEntitlements(a: PlanEntitlements, b: PlanEntitlements): PlanEntitlements {
  const f = a.features, g = b.features;
  return {
    maxAgents: maxLimit(a.maxAgents, b.maxAgents),
    maxWorkspaces: maxLimit(a.maxWorkspaces, b.maxWorkspaces),
    maxSeats: maxLimit(a.maxSeats, b.maxSeats),
    includedUsageUsd: maxLimit(a.includedUsageUsd, b.includedUsageUsd),
    features: {
      sso: f.sso || g.sso,
      audit: f.audit || g.audit,
      onPrem: f.onPrem || g.onPrem,
      crm: f.crm || g.crm,
      finance: f.finance || g.finance,
      support: f.support || g.support,
      analytics: f.analytics || g.analytics,
    },
  };
}

/** The higher-ranked of two plan ids (free < pro < business < enterprise). */
export function higherPlan(a: PlanId, b: PlanId): PlanId {
  return PLAN_RANK[b] > PLAN_RANK[a] ? b : a;
}
