// 🔴 PRESENTATION LAYER - WS9 CheckoutController.
//
// Write-side per-workspace endpoints that go through Stripe-hosted UI:
// Checkout (upgrade) and Customer Portal (manage subscription). PCI scope stays
// minimized — no card data ever touches us. Admin+ gated at the route layer.
//
// Dev posture: when STRIPE_SECRET_KEY is unset, every method short-circuits
// with 503 so the service is runnable without Stripe credentials.

import { Response } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { ApiResponse, AuthzRequest, getPrincipalDisplay } from '@nomik/platform';
import type { Logger } from 'winston';
import type { BillingRepository, PlanId, SubscriptionStatus } from '../../domain/repositories/BillingRepository';
import { StripeClient } from '@infrastructure/billing/StripeClient';

const PLAN_IDS: PlanId[] = ['free', 'pro', 'business', 'enterprise'];

// A workspace with a LIVE Stripe subscription (active/trialing/past_due — it still EXISTS in Stripe)
// must change plans IN PLACE through the Customer Portal (which prorates). A fresh Checkout in
// mode:'subscription' ALWAYS opens a SECOND subscription → the customer is billed twice
// (DEEP-AUDIT-2026-06-15 §1.3). A canceled/incomplete sub is effectively gone, so a new Checkout is
// the correct re-subscribe path. Pure + exported so the rule is unit-locked.
const LIVE_SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = ['active', 'trialing', 'past_due'];
export function activeSubscriptionMustUsePortal(
  current: { stripeSubscriptionId: string | null; status: SubscriptionStatus } | null,
): boolean {
  return !!current?.stripeSubscriptionId && LIVE_SUBSCRIPTION_STATUSES.includes(current.status);
}

export interface CheckoutReturnUrls {
  successUrl: string;
  cancelUrl: string;
  portalReturnUrl: string;
}

export class CheckoutController {
  constructor(
    private readonly billing: BillingRepository,
    private readonly stripe: StripeClient,
    private readonly returnUrls: CheckoutReturnUrls,
    private readonly logger: Logger
  ) {}

  // POST /v1/workspaces/:id/billing/checkout — start a Stripe Checkout session
  // for an upgrade. 503 when Stripe is not configured (dev posture); 409 if
  // already on the plan; 422 if the plan has no stripe_price_id seeded.
  async createCheckout(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      if (!this.stripe.isConfigured()) {
        res.status(503).json(ApiResponse.problem(
          'stripe-not-configured', 'Stripe Not Configured', 503,
          'Stripe is not configured (set STRIPE_SECRET_KEY).', req.path, { requestId }
        ));
        return;
      }
      const planId = req.body?.planId as PlanId;
      if (!PLAN_IDS.includes(planId)) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid planId', req.path,
            [{ field: 'planId', message: 'planId must be free|pro|business|enterprise', code: 'INVALID_VALUE', value: planId }],
            requestId)
        );
        return;
      }
      const plan = await this.billing.getPlan(planId);
      if (!plan) {
        res.status(422).json(
          ApiResponse.validationProblem('Plan not in catalog', req.path,
            [{ field: 'planId', message: 'plan not found in catalog', code: 'INVALID_VALUE', value: planId }],
            requestId)
        );
        return;
      }
      if (!plan.stripePriceId) {
        res.status(422).json(
          ApiResponse.validationProblem('Plan has no Stripe price configured', req.path,
            [{ field: 'planId', message: 'plan.stripe_price_id is null (set STRIPE_PRICE_<PLAN> at boot)', code: 'INVALID_VALUE', value: planId }],
            requestId)
        );
        return;
      }
      const current = await this.billing.getSubscriptionByWorkspace(workspaceId);
      if (current && current.planId === planId && current.status === 'active') {
        res.status(409).json(ApiResponse.problem(
          'already-on-plan', 'Already On Plan', 409,
          `Workspace already on plan '${planId}' (status active).`, req.path, { requestId }
        ));
        return;
      }
      // Double-billing guard (DEEP-AUDIT-2026-06-15 §1.3): a live subscription must change plan IN
      // PLACE via the Customer Portal (with proration) — a fresh Checkout would open a SECOND
      // subscription. The FE catches this problem `type` and seamlessly opens the portal instead.
      if (activeSubscriptionMustUsePortal(current)) {
        res.status(409).json(ApiResponse.problem(
          'active-subscription-use-portal', 'Active Subscription', 409,
          'This workspace already has an active subscription. Plan changes go through the billing portal (which prorates), not a new checkout.',
          req.path, { requestId }
        ));
        return;
      }
      const customerId = await this.billing.getWorkspaceStripeCustomerId(workspaceId);
      const session = await this.stripe.createCheckoutSession({
        workspaceId,
        planId,
        stripePriceId: plan.stripePriceId,
        successUrl: this.returnUrls.successUrl,
        cancelUrl: this.returnUrls.cancelUrl,
        customerId: customerId ?? undefined,
        // When there's no Stripe customer yet, seed Checkout with the
        // authenticated user's email from the JWT (the only trusted source —
        // NEVER accept a client-asserted email here).
        // Route mounts requireHuman → principal.type === 'human' here;
        // getPrincipalDisplay returns the JWT-verified email for new customers.
        customerEmail: customerId ? undefined : getPrincipalDisplay(req).email,
      });
      res.status(200).json(ApiResponse.success({ checkoutUrl: session.url, sessionId: session.id }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to create checkout', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create checkout', req.path, requestId));
    }
  }

  // POST /v1/workspaces/:id/billing/portal — open the Stripe Customer Portal.
  // Requires that the workspace already has a Stripe customer id (i.e. has
  // completed at least one checkout). 409 if not.
  async createPortal(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      const workspaceId = req.ctx?.workspaceId;
      if (!workspaceId) {
        res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId));
        return;
      }
      if (!this.stripe.isConfigured()) {
        res.status(503).json(ApiResponse.problem(
          'stripe-not-configured', 'Stripe Not Configured', 503,
          'Stripe is not configured (set STRIPE_SECRET_KEY).', req.path, { requestId }
        ));
        return;
      }
      const customerId = await this.billing.getWorkspaceStripeCustomerId(workspaceId);
      if (!customerId) {
        res.status(409).json(ApiResponse.problem(
          'no-stripe-customer', 'No Stripe Customer', 409,
          'Workspace has no Stripe customer; complete a checkout first.', req.path, { requestId }
        ));
        return;
      }
      const session = await this.stripe.createPortalSession({
        customerId,
        returnUrl: this.returnUrls.portalReturnUrl,
      });
      res.status(200).json(ApiResponse.success({ portalUrl: session.url }, requestId));
    } catch (error: any) {
      this.logger.error('Failed to create portal session', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to create portal session', req.path, requestId));
    }
  }
}
