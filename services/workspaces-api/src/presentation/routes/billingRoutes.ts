// 🔴 PRESENTATION LAYER - WS9 billing routes.
//
// Routes split across 4 controllers (Cleanup C4) for single-responsibility:
//
//   /v1/billing/plans                              authed; catalog          → PlansController
//   /v1/workspaces/:id/billing/subscription        admin+; subscription    → SubscriptionController
//   /v1/workspaces/:id/billing/entitlements        admin+; entitlements    → SubscriptionController
//   /v1/workspaces/:id/billing/usage               admin+; usage display   → SubscriptionController
//   /v1/workspaces/:id/billing/checkout            admin+; Stripe Checkout → CheckoutController
//   /v1/workspaces/:id/billing/portal              admin+; Stripe Portal   → CheckoutController
//   /webhooks/stripe                               raw body, no JWT, sig   → StripeWebhookController
//
// Per spec §9 'plan/payment changes are RBAC-gated (owner/admin)' — admin admits
// owner too (ROLE_RANK admin=2 < owner=3). Same for reads (admins typically
// need visibility into spend). The webhook is separate (signature is the gate).

import { Router, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, requireWorkspaceActive, primitiveTag, workspaceContext, principalContext, rateLimit, assertCloudOnly } from '@nomik/platform';
import { PlansController } from '@presentation/controllers/PlansController';
import { SubscriptionController } from '@presentation/controllers/SubscriptionController';
import { CheckoutController } from '@presentation/controllers/CheckoutController';
import { OrgBillingController } from '@presentation/controllers/OrgBillingController';
import { StripeWebhookController } from '@presentation/controllers/StripeWebhookController';

export function createBillingRoutes(
  plansController: PlansController,
  subscriptionController: SubscriptionController,
  checkoutController: CheckoutController,
  orgBillingController: OrgBillingController,
  authMiddleware: RequestHandler,
  db: Database
): Router {
  const router = Router();
  // Open-core boundary: billing is a cloud-only (ee/) surface. Under EDITION=oss
  // every billing route refuses with a coded 403 (the OSS frontend also hides it).
  router.use(assertCloudOnly('Billing'));
  const admin = requireRole(db, 'admin', { workspaceParam: 'id' });
  const scoped = workspaceContext(db);
  const active = requireWorkspaceActive(db);
  // IDENTITY-UNIFICATION.md §3.3 — billing is the D16 human-only floor.
  // Every billing surface mounts requireHuman + primitiveTag('billing.manage')
  // so the human-only-enforcement CI gate can prove this primitive is enforced.
  const humanOnly = requireHuman();
  const billingPrimitive = primitiveTag('billing.manage');
  // Light per-workspace rate-limit on the upgrade flow to keep accidental loops
  // from spamming Stripe.
  const limitCheckout = rateLimit({ by: 'workspace', max: 10, windowMs: 60_000 });

  router.get('/billing/plans', authMiddleware,
    (req, res) => plansController.listPlans(req as any, res));

  router.get('/workspaces/:id/billing/subscription', authMiddleware, admin, humanOnly, billingPrimitive, scoped,
    (req, res) => subscriptionController.getSubscription(req as any, res));

  router.get('/workspaces/:id/billing/entitlements', authMiddleware, admin, humanOnly, billingPrimitive, scoped,
    (req, res) => subscriptionController.getEntitlements(req as any, res));

  router.get('/workspaces/:id/billing/usage', authMiddleware, admin, humanOnly, billingPrimitive, scoped,
    (req, res) => subscriptionController.getUsage(req as any, res));

  router.post('/workspaces/:id/billing/checkout', authMiddleware, admin, humanOnly, billingPrimitive, scoped, active, limitCheckout,
    (req, res) => checkoutController.createCheckout(req as any, res));

  router.post('/workspaces/:id/billing/portal', authMiddleware, admin, humanOnly, billingPrimitive, scoped, active, limitCheckout,
    (req, res) => checkoutController.createPortal(req as any, res));

  // org-as-billing-parent (Slice B): the org's plan + checkout. Org-scoped (NOT a workspace), so we use
  // principalContext (sets req.principal — no workspace ctx) and gate on org membership IN the controller
  // (read identity.organization_member); checkout is owner-only. Human-only billing floor preserved.
  const limitOrgCheckout = rateLimit({ by: 'user', max: 10, windowMs: 60_000 });
  router.get('/organizations/:orgId/billing', authMiddleware, principalContext(db), humanOnly, billingPrimitive,
    (req, res) => orgBillingController.getOrgBilling(req as any, res));
  router.post('/organizations/:orgId/billing/checkout', authMiddleware, principalContext(db), humanOnly, billingPrimitive, limitOrgCheckout,
    (req, res) => orgBillingController.createOrgCheckout(req as any, res));
  router.post('/organizations/:orgId/billing/portal', authMiddleware, principalContext(db), humanOnly, billingPrimitive, limitOrgCheckout,
    (req, res) => orgBillingController.createOrgPortal(req as any, res));

  return router;
}

// Separate router for the Stripe webhook — mounted at the app root (not under
// /v1). The controller verifies the signature against req.rawBody — the EXACT bytes Stripe sent,
// captured by the global express.json verify hook for this path (server.ts capturesRawBody); the
// parsed JSON object would invalidate the sig.
export function createStripeWebhookRoutes(controller: StripeWebhookController): Router {
  const router = Router();
  router.use(assertCloudOnly('Billing'));
  router.post(
    '/webhooks/stripe',
    // No route-level express.raw: the global express.json (server.ts) runs first and owns the body —
    // its verify hook captures req.rawBody for this path (capturesRawBody), and the controller
    // verifies the signature against req.rawBody. A route-level raw() here could never see the bytes
    // (the JSON parser already consumed the stream) → every webhook 400'd. DEEP-AUDIT §re-verify P0-1.
    (req, res) => controller.handleStripeWebhook(req, res)
  );
  return router;
}
