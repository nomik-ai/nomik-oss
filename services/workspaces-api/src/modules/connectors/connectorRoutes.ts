// 🔴 PRESENTATION LAYER - WS4 Phase 1 routes.
//
// All routes mount under /v1. The workspace context is read from the URL
// param `:workspaceId` (matches @nomik/platform/authz `resolveWorkspaceId`
// default) and bound to app.current_workspace by workspaceContext — so the
// X-Workspace-Id header isn't required, the URL IS the workspace.
//
// Member role required for binding/automation reads and creates; revoke +
// automation create are operator-typical actions but Phase 1 keeps the
// floor at `member` (WS11's gate engine will refine to per-class human-only
// when wired in).
//
// FIX-2 P0-2: every middleware is mounted PER-ROUTE rather than at the
// sub-router root. The previous `router.use(authMiddleware); router.use(
// requireRole('member')); router.use(workspaceContext)` chain ran on every
// request that reached this router — including sibling-router paths under /v1
// (capabilities, squads, the unauthenticated NATS resolver). Per-route
// mounting matches the pattern in workspaceRoutes and keeps each handler's
// middleware chain explicit + local.

import { Router, raw, type RequestHandler } from 'express';
import { Database, requireRole, requireHuman, requireWorkspaceActive, primitiveTag, workspaceContext, principalContext, requireServiceAuth } from '@nomik/platform';
import type { ConnectorsController } from './ConnectorsController';
import type { InboundWebhookController } from './InboundWebhookController';
import { bindEgressContext } from './provider-cloud/egressContext';

/** Run middlewares in order as a SINGLE RequestHandler (keeps Express route-overload inference,
 *  unlike a middleware array). Each mw's next() advances the chain; an error short-circuits. */
function chainHandlers(...mws: RequestHandler[]): RequestHandler {
  return (req, res, next) => {
    let i = 0;
    const run = (err?: unknown): void => {
      if (err) return next(err);
      const mw = mws[i++];
      if (!mw) return next();
      mw(req, res, run);
    };
    run();
  };
}

/** Separate router for the unauthenticated POST /webhooks/:workspaceId/:kind/:bindingId
 *  receiver. Mounted at the app root BEFORE express.json() so the raw body
 *  reaches the signature verifier untouched — same pattern as
 *  createStripeWebhookRoutes (handoff §6C, Stripe-style). */
export function createInboundWebhookRoutes(webhookController: InboundWebhookController): Router {
  const router = Router();
  const { webhookRateLimit } = require('./webhookRateLimit') as typeof import('./webhookRateLimit');
  // Phase E C13 — per-binding rate-limit. Defaults to 600/min (10/sec
  // average with burst); a leaked binding URL becomes capped at the
  // edge instead of churning audit-log + NATS publish attempts.
  router.post(
    '/v1/webhooks/:workspaceId/:kind/:bindingId',
    raw({ type: '*/*', limit: '2mb' }),
    webhookRateLimit(),
    (req, res) => webhookController.handle(req, res),
  );
  return router;
}

export function createConnectorRoutes(
  controller: ConnectorsController,
  authMiddleware: RequestHandler,
  db: Database,
  webhookController?: InboundWebhookController,
  systemHealthController?: import('./SystemHealthController').SystemHealthController,
): Router {
  const router = Router({ mergeParams: true });
  const member = requireRole(db, 'member');
  // `scoped` resolves req.ctx.workspaceId AND binds it into the provider-cloud egress ALS
  // (bindEgressContext) so a PROVIDER_CLOUD_REAL_WORKSPACES workspace hits real providers
  // (OAuth consent + token exchange + action egress) while others stay mocked. Composed into a
  // SINGLE RequestHandler (not an array) so Express's route overload still infers handler params.
  // See provider-cloud/egressContext.ts.
  const scoped = chainHandlers(workspaceContext(db), bindEgressContext());
  const active = requireWorkspaceActive(db);
  // IDENTITY-UNIFICATION.md §3.3 — credential grants, OAuth flows, revocation,
  // automation-rule authoring, and the operator-only webhook+replay surfaces
  // are human contracts. requireHuman() 403s agents at the route boundary
  // with code=agent_forbidden so Oracle's prompt recognizes the boundary
  // instead of confabulating around the downstream failure.
  const humanOnly = requireHuman();
  // The /me/* surfaces carry NO :workspaceId and skip `member`/`scoped`, so the
  // usual requireRole (which needs a workspace to resolve membership) can't set
  // req.principal here. principalContext resolves the human principal GLOBALLY
  // (ensureHumanPrincipal, no workspace) so `humanOnly` + the controller see it —
  // mirrors the invite-accept route. Without it, req.principal stayed undefined
  // and requireHuman 401'd every caller (the Personal-connections tab was dead).
  const principalGlobal = principalContext(db);

  // Catalog is workspace-scoped (returns what's available for connecting THIS
  // workspace; in v1 the catalog is global but kept under the workspace mount
  // so a future per-tier or per-region filter has a place to live).
  router.get('/workspaces/:workspaceId/connectors/catalog', authMiddleware, member, scoped, (req, res) =>
    controller.listCatalog(req, res),
  );

  // Per-connector action catalog (Zod schemas converted to JSON Schema).
  // Powers the workflow editor's connector_action step config (auto-form).
  router.get('/workspaces/:workspaceId/connectors/:kind/actions', authMiddleware, member, scoped, (req, res) =>
    controller.listConnectorActions(req, res),
  );

  // ── Mock connectors (dev/training only — MOCK-INTEGRATIONS-AND-CURRICULUM.md) ──
  // Force-create an ACTIVE mock binding (oauth-only kinds can't paste-bind) + seed
  // its deterministic world. Gated INSIDE the controller (404 unless MOCK_PROVIDER_CLOUD
  // is set), so the surface is invisible in production. Registered before the
  // `:kind` routes so 'mock' is never captured as a connector kind.
  router.post('/workspaces/:workspaceId/connectors/mock/bind', authMiddleware, member, scoped, active, (req, res) =>
    controller.mockBind(req, res),
  );
  router.post('/workspaces/:workspaceId/connectors/mock/seed', authMiddleware, member, scoped, (req, res) =>
    controller.mockSeed(req, res),
  );
  // MOCK-QA-CONSOLE — read-only mock-world inspection for the operator's
  // validation surface ("did the agent draft the right Gmail emails?"). Gated
  // 404 unless MOCK_PROVIDER_CLOUD. Registered before `:kind` so 'mock' is never
  // captured as a connector kind.
  router.get('/workspaces/:workspaceId/connectors/mock/connectors', authMiddleware, member, scoped, (req, res) =>
    controller.mockConnectors(req, res),
  );
  router.get('/workspaces/:workspaceId/connectors/mock/worlds', authMiddleware, member, scoped, (req, res) =>
    controller.mockWorlds(req, res),
  );
  router.get('/workspaces/:workspaceId/connectors/mock/:kind/world', authMiddleware, member, scoped, (req, res) =>
    controller.mockWorld(req, res),
  );
  // MOCK-CONNECT-PARITY P5b — deliver a SIGNED simulated provider webhook
  // through the REAL inbound rails (secret upsert → signed POST → verifier →
  // events plane → workflow/automation triggers). Gated 404 unless
  // MOCK_PROVIDER_CLOUD. humanOnly mirrors test-fire: forging a provider event
  // is an operator act (and the loopback webhook-secret upsert is humanOnly).
  router.post('/workspaces/:workspaceId/connectors/mock/webhook', authMiddleware, member, humanOnly, scoped, active, (req, res) =>
    controller.mockWebhook(req, res),
  );
  // Stream a pooled mock document's RAW bytes (real file, real size). Gated 404
  // unless MOCK_PROVIDER_CLOUD is set. Registered before `:kind` routes so 'mock' is
  // never captured as a connector kind.
  router.get('/workspaces/:workspaceId/connectors/mock/document/:documentId', authMiddleware, member, scoped, (req, res) =>
    controller.mockDocument(req, res),
  );
  // PRODUCTION deliver-contract byte route — streams REAL connector document bytes by
  // re-dispatching the encoded SDK byte-fetch (documentDelivery.ts). Registered AFTER the
  // 'mock' route so 'mock' is never captured as :kind. Agent-authorized (member floor).
  router.get('/workspaces/:workspaceId/connectors/:kind/document/:ref', authMiddleware, member, scoped, (req, res) =>
    controller.connectorDocument(req, res),
  );

  // Bindings
  router.get('/workspaces/:workspaceId/connectors', authMiddleware, member, scoped, (req, res) =>
    controller.listBindings(req, res),
  );

  // next-UX P4 (frame 14) — the agent reach matrix (what connectors this agent may call), derived
  // from bindings × the fail-closed scope rule. Member + scoped; agent-callable like listBindings.
  router.get('/workspaces/:workspaceId/agents/:agentId/reach', authMiddleware, member, scoped, (req, res) =>
    controller.reach(req, res),
  );

  // ── CONNECTOR-PRINCIPAL-BINDING §11.1 — the user-scoped "my connections" surface ─────────────
  // USER-scoped (no :workspaceId, no `scoped` middleware): the signed-in human manages their own
  // personal bindings across every workspace from their account page. The controller reaches across
  // workspaces via the superuser client, filtered strictly to req.principal.id. humanOnly — an agent
  // has no personal account surface (and must never enumerate members' personal connections).
  router.get('/me/connections', authMiddleware, principalGlobal, humanOnly, (req, res) =>
    controller.listPersonalConnections(req, res),
  );
  router.delete('/me/connections/:bindingId', authMiddleware, principalGlobal, humanOnly, (req, res) =>
    controller.disconnectPersonalConnection(req, res),
  );
  // NOTE (CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D5) — a `PATCH /me/connections/:id/default`
  // account-picker setter is intentionally NOT shipped yet: first-account-wins already sets the
  // default at OAuth time and resolveByKind honors it, and there is no `/me` UI to flip it. Add the
  // route + setDefaultPersonalBinding back when that picker exists, rather than ship a dead endpoint.
  // LLM paste-an-API-key path (and any future non-OAuth connector that
  // submits its credential server-side). The structural ToS guardrail per
  // D52 lives in createConnection() — banned (kind, authMode) pairs get
  // rejected with 409 because the connector's authModes whitelist literally
  // excludes them.
  router.post('/workspaces/:workspaceId/connectors/:kind/connections', authMiddleware, member, humanOnly, primitiveTag('credential.grant'), scoped, active, (req, res) =>
    controller.createConnection(req, res),
  );
  // Generic one-shot setup flow — OpenAI admin-key mint today, WIF flows
  // (Anthropic + Vertex) later. Per-(kind, authMode) deriver lookup in
  // credentialDerivers.ts — adding a new deriver = no route change.
  router.post('/workspaces/:workspaceId/connectors/:kind/derive', authMiddleware, member, humanOnly, primitiveTag('credential.grant'), scoped, active, (req, res) =>
    controller.deriveCredential(req, res),
  );
  router.post('/workspaces/:workspaceId/connectors/:kind/oauth/start', authMiddleware, member, humanOnly, primitiveTag('credential.grant'), scoped, active, (req, res) =>
    controller.oauthStart(req, res),
  );
  // MOCK-CONNECT-PARITY P2 — the simulated provider consent page. PUBLIC like
  // the callback below (the popup navigates here with no JWT; the signed state
  // is the sole authority) and 404-gated on MOCK_PROVIDER_CLOUD inside the
  // controller. Instantly 302s back to the real callback with a ~ws~-marked
  // code, so everything downstream is the production code path.
  router.get('/connectors/:kind/oauth/mock-authorize', (req, res) =>
    controller.oauthMockAuthorize(req, res),
  );
  // OAuth callback — workspace-AGNOSTIC so ONE redirect URI per connector kind,
  // registered once with the provider, covers every tenant. PUBLIC: the provider
  // redirects the browser here with no JWT; authority is the signed `state`
  // token (verifyOAuthState inside controller.oauthCallback), which also carries
  // the workspace + principal and binds the RLS context (runInWorkspace) for the
  // vault write. No :workspaceId in the path and no workspaceContext middleware —
  // the state IS the workspace authority.
  router.get('/connectors/:kind/oauth/callback', (req, res) =>
    controller.oauthCallback(req, res),
  );
  router.delete('/workspaces/:workspaceId/connectors/:bindingId', authMiddleware, member, humanOnly, scoped, active, (req, res) =>
    controller.revokeBinding(req, res),
  );
  // AGENT-CAPABILITY-GAP-AUDIT Phase 2 — agent-callable, GATED revoke (member floor, NOT humanOnly).
  // An agent's request holds a connector.revoke approval (access-class → a human approves); a human
  // hitting it is self-authorizing → revoked now. The humanOnly DELETE above stays the direct path.
  router.post('/workspaces/:workspaceId/connectors/:bindingId/revoke-request', authMiddleware, member, scoped, active, (req, res) =>
    controller.requestRevokeBinding(req, res),
  );

  // Automations — createAutomation is a workspace governance act (defines a
  // rule that runs on inbound events). Class C: humans author rules; agents
  // invoke via the existing connector dispatch + workflow paths.
  router.post('/workspaces/:workspaceId/automations', authMiddleware, member, humanOnly, scoped, active, (req, res) =>
    controller.createAutomation(req, res),
  );
  router.get('/workspaces/:workspaceId/automations', authMiddleware, member, scoped, (req, res) =>
    controller.listAutomations(req, res),
  );

  // ── Actions (WS-CONNECTORS-MARKETPLACE §3 + P7) ─────────────────────────
  // Workspace-scoped dispatch for connector actions. The MCP hot-load
  // (agent-runtime/mcp-agent-server/connectors-registry.js) calls this
  // route to invoke per-connection actions on behalf of agents. The route
  // lives under :workspaceId so the workspaceContext middleware binds RLS;
  // the controller cross-checks binding.workspaceId for defense-in-depth.
  router.post(
    '/workspaces/:workspaceId/connections/:bindingId/actions/:actionName',
    authMiddleware, member, scoped, active,
    (req, res) => controller.dispatchAction(req, res),
  );

  // ── By-KIND dispatch (CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §1 / D-CPBH-1) ──
  // The MCP tool surface is now ONE `<kind>_action` per distinct kind (not per
  // binding), because WHICH binding to use — a member's personal Gmail vs the
  // workspace Gmail of the same kind — is chosen by the acting principal, known
  // only at call time (the X-Waker-Assertion). This route resolves kind → the
  // right binding via ConnectionResolver.resolveByKind(acting) and then runs the
  // SAME dispatch as the by-id route. The by-id route above stays for the explicit-
  // bindingId path (admin/test). `:kind` is shadow-safe: the literal mock/catalog
  // routes are registered earlier, and this is a 3-segment POST (`:kind/actions/
  // :actionName`) that can't collide with the 2-segment mock POSTs.
  router.post(
    '/workspaces/:workspaceId/connectors/:kind/actions/:actionName',
    authMiddleware, member, scoped, active,
    (req, res) => controller.dispatchActionByKind(req, res),
  );

  // ── Action approvals (ACTION-APPROVAL-GATE.md P3) ───────────────────────────
  // NDB-0 (approval KV→PG drain) — agent-RAISED approvals (adhoc / agent.hire /
  // workflow.activate) land in the SAME action_approval store as connector gates.
  // Class A write: the requesting AGENT calls this (requesterId = its principal,
  // server-derived); server-execute kinds are rejected in-handler. Mirrors the
  // agent-callable dispatch chain above.
  router.post(
    '/workspaces/:workspaceId/approvals',
    authMiddleware, member, scoped, active,
    (req, res) => controller.createApproval(req, res),
  );
  // HITL / training-harness seed (CR-approval-state-seed-surface): mint a PENDING approval with an
  // EXPLICIT requesterId so a solo probe can fetch/resolve a real approver-side queue. Human-only —
  // an in-sandbox agent JWT can never forge an approval as another principal.
  router.post(
    '/workspaces/:workspaceId/approvals/seed',
    authMiddleware, member, humanOnly, scoped, active,
    (req, res) => controller.seedApproval(req, res),
  );
  // A held connector action surfaces here. Resolving is a human-only floor
  // (capabilities `approval.resolve`): an agent CANNOT approve its own gate.
  // On approve the platform executes the held action server-side (D-AG-5).
  router.post(
    '/workspaces/:workspaceId/approvals/:id/resolve',
    authMiddleware, member, humanOnly, primitiveTag('approval.resolve'), scoped,
    (req, res) => controller.resolveApproval(req, res),
  );
  // NDB-0 — agent-facing resolve/retract for PEER-raised judgment gates. The named-
  // approver-or-Oracle authority is enforced server-side (evaluatePeerResolve) and the
  // money/destructive floor stays human-only regardless of the named approver. Humans
  // keep the human-only /resolve + /cancel routes above/below.
  router.post(
    '/workspaces/:workspaceId/approvals/:id/peer-resolve',
    authMiddleware, member, primitiveTag('approval.resolve.peer'), scoped, active,
    (req, res) => controller.peerResolveApproval(req, res),
  );
  router.post(
    '/workspaces/:workspaceId/approvals/:id/retract',
    authMiddleware, member, scoped, active,
    (req, res) => controller.retractApproval(req, res),
  );
  // Pending list + single read — Class A (member): agents may observe what's
  // awaiting a human so they don't re-raise the same action.
  router.get('/workspaces/:workspaceId/approvals', authMiddleware, member, scoped, (req, res) =>
    controller.listApprovals(req, res),
  );
  router.get('/workspaces/:workspaceId/approvals/:id', authMiddleware, member, scoped, (req, res) =>
    controller.getApproval(req, res),
  );

  // Operator-initiated cancel of a pending approval. Cascades to revoke
  // any standing grant tied to the approval. Human-only floor; agents use
  // the agent-side approval_cancel MCP tool which routes to the KV path.
  router.post(
    '/workspaces/:workspaceId/approvals/:id/cancel',
    authMiddleware, member, humanOnly, primitiveTag('approval.cancel'), scoped,
    (req, res) => controller.cancelApproval(req, res),
  );

  // ── Standing grants (APPROVAL-FLOW-REDESIGN — "approve once") ────────────
  // Operators see + revoke standing grants. Class A read (member); revoke is
  // human-only (an agent must not be able to revoke its own permission).
  router.get('/workspaces/:workspaceId/grants', authMiddleware, member, scoped, (req, res) =>
    controller.listGrants(req, res),
  );
  router.post(
    '/workspaces/:workspaceId/grants/:id/revoke',
    authMiddleware, member, humanOnly, primitiveTag('grant.revoke'), scoped,
    (req, res) => controller.revokeGrant(req, res),
  );

  // ── Mandates (a grant WITH a budget — signed spend authority) ────────────
  // Sign a mandate (human-only floor — authorizing repeated in-envelope spend)
  // + list active mandates (member read). REVOKE reuses /grants/:id/revoke (a
  // mandate IS a grant row), so there's no separate revoke route.
  router.post(
    '/workspaces/:workspaceId/mandates',
    authMiddleware, member, humanOnly, scoped,
    (req, res) => controller.createMandate(req, res),
  );
  router.get('/workspaces/:workspaceId/mandates', authMiddleware, member, scoped, (req, res) =>
    controller.listMandates(req, res),
  );
  // Spend ledger for one mandate — every payment it made (reversed-flagged). Member
  // read; agents self-scoped to their own mandate in the controller.
  router.get('/workspaces/:workspaceId/mandates/:id/debits', authMiddleware, member, scoped, (req, res) =>
    controller.listMandateDebits(req, res),
  );

  // Review-tier data-access log — the GDPR trail of which agent read/exported what
  // `data`-category resource, when, with what outcome (the logReview records).
  // Member read; agents self-scoped to their own in the controller.
  router.get('/workspaces/:workspaceId/review-log', authMiddleware, member, scoped, (req, res) =>
    controller.listReviewLog(req, res),
  );

  // Money operational surfaces (workspace-web Grants view): the Payments feed +
  // the "needs attention" list of crash-leaked reservations. Reads are member;
  // resolving a leak (confirm/reverse) is human-only — reversing frees money.
  router.get('/workspaces/:workspaceId/payments', authMiddleware, member, scoped, (req, res) =>
    controller.listPayments(req, res),
  );
  router.get('/workspaces/:workspaceId/reservations/stale', authMiddleware, member, scoped, (req, res) =>
    controller.listStaleReservations(req, res),
  );
  router.post('/workspaces/:workspaceId/reservations/:dispatchId/resolve', authMiddleware, member, humanOnly, scoped, (req, res) =>
    controller.resolveStaleReservation(req, res),
  );

  // ── Phase E (inbound webhooks, handoff §6C) ───────────────────────────
  //
  // Inbound webhook receiver — NO JWT (provider has none); signature header
  // is the only authority. Raw body needed for HMAC; mounted with
  // express.raw({ type: '*/*' }) so req.body is a Buffer the controller
  // hashes directly.
  //
  // URL shape: POST /v1/webhooks/:workspaceId/:kind/:bindingId
  //   workspaceId in the URL lets workspaceContext bind the RLS GUC
  //   BEFORE we do any DB lookup. The bindingId + workspaceId pair is
  //   non-secret (operators paste the URL into the provider's UI); the
  //   signing secret + the signature header is what authenticates the
  //   inbound event.
  if (webhookController) {
    // Phase E C13 — per-binding rate-limit for the PUBLIC inbound receiver. The
    // purpose-built limiter (webhookRateLimit.ts) keys on req.params.bindingId, so
    // a leaked/brute-forced binding URL is capped at the edge (600/min/binding)
    // BEFORE each signature-invalid attempt costs a PG audit-insert + NATS publish.
    // (The whatsapp platform routes below have no bindingId in the path — they
    // key on phone_number_id at routing time — so the per-binding limiter is
    // applied only to the :bindingId receiver.)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { webhookRateLimit } = require('./webhookRateLimit') as typeof import('./webhookRateLimit');
    // ── WhatsApp Tech-Provider (Model A) — ONE app-level URL for ALL tenants.
    // Nomik owns the Meta App; customers connect their WABA via Embedded
    // Signup, and Meta posts every tenant's events here. Routing is by
    // phone_number_id (migration 127 index), NOT the URL. Platform-level
    // verify_token + App Secret (env), not per-binding. Registered before the
    // 4-segment per-binding routes below; 2 segments so no path collision.
    // (Model B — bring-your-own-app — still uses the per-binding routes.)
    router.get('/webhooks/whatsapp', (req, res) =>
      webhookController.handleWhatsappPlatformVerify(req, res),
    );
    router.post('/webhooks/whatsapp', (req, res) =>
      webhookController.handleWhatsappPlatform(req, res),
    );

    // Inbound receiver — NO JWT (provider has none); signature header is
    // the only authority. server.ts's express.json({verify}) captures the
    // raw request bytes for /v1/webhooks/* and stashes them on req.rawBody.
    // webhookRateLimit() caps per-binding before the controller spends a DB
    // round-trip / NATS publish on each (possibly signature-invalid) hit.
    router.post('/webhooks/:workspaceId/:kind/:bindingId', webhookRateLimit(), (req, res) =>
      webhookController.handle(req, res),
    );
    // Meta-family webhook verification challenge. WhatsApp / Facebook /
    // Instagram all send a GET with `hub.mode=subscribe&hub.verify_token=<t>
    // &hub.challenge=<echo>` before they'll accept the URL the operator
    // pasted in their Developer Console. Authority = the verify_token the
    // operator registered via POST .../webhook-secret (separate from the
    // signing secret used for POST HMAC). Other providers ignore GETs on
    // this path; we 400 unknown hub.mode to make the wrong-provider-hit
    // diagnostic obvious in the audit log.
    router.get('/webhooks/:workspaceId/:kind/:bindingId', (req, res) =>
      webhookController.handleVerify(req, res),
    );

    // Operator-facing — register/rotate the inbound signing secret. humanOnly:
    // pasting a provider's signing secret is a credential.grant act.
    router.post(
      '/workspaces/:workspaceId/connectors/:kind/:bindingId/webhook-secret',
      authMiddleware, member, humanOnly, primitiveTag('credential.grant'), scoped,
      (req, res) => webhookController.registerWebhookSecret(req, res),
    );
    // Status read-out for the Console Triggers tab. Class A — agents can read
    // workspace trigger state for observability.
    router.get(
      '/workspaces/:workspaceId/connectors/:kind/:bindingId/webhook-status',
      authMiddleware, member, scoped,
      (req, res) => webhookController.webhookStatus(req, res),
    );

    // Tier 3.1 — Operator-initiated synthetic event. humanOnly: only an
    // operator may forge a synthetic provider event for testing.
    router.post(
      '/workspaces/:workspaceId/connectors/:kind/:bindingId/test-fire',
      authMiddleware, member, humanOnly, scoped,
      (req, res) => webhookController.testFire(req, res),
    );

    // Tier 3.2 — Replay a past audit-log row. humanOnly: replay is an
    // operator-initiated repair action.
    router.post(
      '/workspaces/:workspaceId/connector-audit-log/:id/replay',
      authMiddleware, member, humanOnly, scoped,
      (req, res) => webhookController.replayAuditEvent(req, res),
    );
  }

  // Phase E C9 — operator system-health endpoint. Returns the per-
  // workspace pool / stream / consumer state in one shape so the
  // Triggers tab can render a single coloured chip. Member-floor read.
  if (systemHealthController) {
    router.get(
      '/workspaces/:workspaceId/connectors/system-health',
      authMiddleware, member, scoped,
      (req, res) => systemHealthController.getHealth(req, res),
    );
  }

  return router;
}

// ── BROWSER-CONTROL T1.1 — the s2s provisioning router ────────────────────────────────
// Pinned to caller 'runtime-api' (a leaked agent JWT can't reach it — only a runtime-api-
// signed s2s token passes). runtime-api forwards a browser-captured credential here; the
// controller authorizes off the token's (workspaceId, agentPrincipalId) claims, validates +
// vaults the secret, and creates the binding. Mounted at /v1 (the path carries its own
// `/connectors/_s2s/` prefix). NO workspaceContext middleware — the controller binds RLS via
// db.runInWorkspace using the token-asserted workspaceId (same as adminS2sRoutes / voice s2s).
export function createConnectorS2sRoutes(controller: ConnectorsController): Router {
  const router = Router();
  router.post('/connectors/_s2s/provision', requireServiceAuth('runtime-api'), (req, res) =>
    controller.provisionViaBrowserS2s(req, res),
  );
  return router;
}
