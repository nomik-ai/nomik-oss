// 🔴 PRESENTATION LAYER - WS4 Phase 1 connectors + automations controller.
//
// Routes (mounted under /v1):
//   GET    /v1/workspaces/:id/connectors                         → list bindings
//   POST   /v1/workspaces/:id/connectors/:kind/oauth/start       → 302 to provider
//   GET    /v1/workspaces/:id/connectors/:kind/oauth/callback    → token exchange
//   DELETE /v1/workspaces/:id/connectors/:bindingId              → revoke
//   POST   /v1/workspaces/:id/automations                        → create rule
//   GET    /v1/workspaces/:id/automations                        → list rules
//
// Workspace scoping: the X-Workspace-Id header + workspaceContext middleware
// already bound the RLS GUC by the time the controller runs (per the router
// chain). The :id in the URL is the same workspace — repo writes are RLS-
// scoped so an X-Workspace-Id ≠ :id mismatch can't write across tenants, but
// we still re-derive workspaceId from req.ctx for consistency with the rest
// of workspaces-api.
//
// Per WS4 §2.3 the OAuth callback writes the access_token into
// @nomik/platform/vault (AES-256-GCM AAD-bound to workspaceId), and the
// connector_binding row stores only the vault key_name — cleartext never
// touches Postgres or logs.

import type { Request, Response } from 'express';
import { z } from 'zod';
import { ApiResponse, ApprovalCreateInputSchema, approvalExpiry, encryptSecret, decryptSecret, evaluateGate, riskCategoryForActionKind, IDENTITY_ERROR_CODES, type AuthzRequest, type AutonomyPosture, type ServiceAuthedRequest, type TypedAction } from '@nomik/platform';
import { connectorVaultAad } from './vaultAad';
import { Database } from '@nomik/platform';
import { scopesForStage, isStageKnown } from '@nomik/platform';
import { ActionApprovalRepository } from '../approvals/ActionApprovalRepository';
import { liveEnv, dynamicEnv } from '../../infrastructure/config/environment';
import { ActionApprovalService } from '../approvals/ActionApprovalService';
import { ActionGrantRepository } from '../approvals/ActionGrantRepository';
import { PostgresContextGrantRepository } from '../context/infrastructure/PostgresContextGrantRepository';
import { resolveGoalBoundarySignal } from '../goals/application/goalBoundaryGate';
import { evaluatePeerResolve } from '../approvals/peerResolve';
import { withAutonomyDefaults } from '../../infrastructure/repositories/PostgresAutonomyRepository';
import { getConnector, isOAuthConfigured, listConnectors } from './registry';
import { MANDATE_CREATE_SCHEMA } from './mandateSchemas';
import type { MandateSpend } from './notifySpend';
import { getDocumentBytes } from './mock/documents/manifest';
import { patchWorld, seedWorld, readWorld, listWorldKinds } from './provider-cloud/state';
import { mockCredentialFor, providerCloudKinds } from './provider-cloud/mockCredentials';
import { CUSTOMERS, INVOICES, VENDORS, PEOPLE, OUR_COMPANY } from './mock/providers/_seed';
import { MARKETPLACE_DESCRIPTORS } from './marketplace/descriptors';
import { isMockConnectable, isMockOAuthConnectable } from './provider-cloud/install';
import { isRealKind } from './provider-cloud/realKinds';
import { buildStripeWebhook, type SimulatedWebhook } from './provider-cloud/webhooks';
import { getCapabilities, getAliases, getSynonymsForKind } from './capabilities';
import { categoryForKind, brandDomainForKind } from './brandMeta';
import { listInboundCapableKinds } from './webhooks/dispatcher';
import { mintOAuthState, verifyOAuthState, SUBDOMAIN_REGEX } from './oauthState';
import { resolveInstallScope, type BindingScope } from './scopePolicy';
import {
  AuthMethodSchema,
  AutomationRuleInsertSchema,
  ConnectorKindSchema,
  type AuthMethod,
  type ConnectorKind,
  type ConnectorBindingRow,
} from './types';
import { validateLlmCredential, llmDescriptor } from './llm';
import { validateMarketplaceCredential, isMarketplaceApiKeyKind } from './validators/marketplace';
import { fetchWhatsappPhoneNumber } from './adapters/whatsapp/oauth';
import { getDeriver } from './credentialDerivers';
import type { ConnectorRepository } from './domain/ConnectorRepository';
import type { AutomationRepository } from './domain/AutomationRepository';
import { dispatchConnectorAction, DISPATCH_HTTP_STATUS } from './actionDispatcher';
import { resolveActingPrincipal, type ActingPrincipalReq } from './actingPrincipal';
import { ConnectionResolver, type ResolveOutcome } from './ConnectionResolver';
import { buildReachMatrix } from './reachMatrix';
import { decodeDocumentRef, bytesFromSdkResult } from './documentDelivery';
import { AUDIT_PRIMITIVES, type AuditLogService } from '../audit';
import appConfig from '@config/environment';

// Wire shape for POST /v1/workspaces/:workspaceId/approvals — the agent-raised
// approval create (NDB-0 KV→PG drain). Exported so the regression gate exercises
// the EXACT schema the route mounts (the CORS_OPTIONS pattern). Three contracts:
//   1. workspaceId / requesterId / backend are OMITTED + the schema is strict →
//      a body trying to inject any of them is REJECTED (they are server-derived).
//   2. Server-execute kinds (connector.action, records.action) are REJECTED —
//      the platform mints those at the gated dispatch itself; accepting them here
//      would let an agent stage an arbitrary replayable action for the platform
//      to execute on approve.
//   3. Everything else is the canonical platform ApprovalCreateInput.
export const AGENT_APPROVAL_CREATE_BODY = ApprovalCreateInputSchema
  .omit({ workspaceId: true, requesterId: true, backend: true })
  .superRefine((body, ctx) => {
    if (body.action.kind === 'connector.action' || body.action.kind === 'records.action') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['action', 'kind'],
        message: `action.kind '${body.action.kind}' approvals are minted by the platform gate at dispatch — they cannot be raised directly`,
      });
    }
  });

// Wire shape for POST /v1/workspaces/:id/connectors/:kind/derive — the
// generic one-shot setup flow (OpenAI admin-key → svc-acct today;
// Anthropic WIF + Vertex WIF later). Each (kind, authMode) registers its
// own CredentialDeriver in modules/connectors/credentialDerivers.ts; the
// controller routes by lookup, never knows the per-deriver payload shape.
const DeriveCredentialBodySchema = z
  .object({
    authMode: AuthMethodSchema,
    // The deriver's `derive(input, ctx)` validates the per-flow shape; here
    // we only enforce that the payload exists and is an object. Each
    // deriver's `OpenaiAdminMintInput` (or future Anthropic/Vertex WIF
    // input types) lives next to the deriver implementation.
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

// Wire shape for POST /v1/workspaces/:id/connectors/:kind/connections — the
// LLM-style paste-an-API-key flow. authMode + payload are validated server-
// side against the connector's declared authModes whitelist (per D52, that's
// where the structural ToS guardrail lives — anthropic+subscription is
// rejected here as 409 mode-not-allowed because the AnthropicConnector's
// authModes array LITERALLY DOES NOT contain 'subscription').
// Exported for the contract test in test/connectors/create-connection-body-schema-test.ts
// — the wire body shape is the integration boundary and the test asserts that
// the controller-layer parse never refuses a connector for not matching the
// LLM-only `{ apiKey }` shape (regression: pre-2026-05-26 it did, which broke
// every non-LLM api_key kind — Qonto, Twilio, Wise, …).
export const CreateConnectionBodySchema = z
  .object({
    authMode: AuthMethodSchema,
    // Payload is `{}`-typed here on purpose: each (kind, authMode) has its own
    // shape (LLM kinds = `{ apiKey }`, Qonto = `{ login, secretKey }`, Twilio =
    // `{ accountSid, authToken }`, WhatsApp = `{ accessToken, phoneNumberId }`,
    // …) and the per-kind validator owns enforcement — validateLlmCredential
    // for the three LLMs, validateMarketplaceCredential for every marketplace
    // api_key kind. Both return a typed `malformed_payload` reason that the
    // catch below renders as 412, so a wrong shape still fails fast with a
    // precise error. Mirrors the sibling DeriveCredentialBodySchema above.
    payload: z.record(z.string(), z.unknown()),
  })
  .strict();

// Controllers consume req.principal exclusively (IDENTITY-UNIFICATION.md §1.1).
type AuthedReq = AuthzRequest;

/** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D6 — the version of the consent copy shown at install,
 *  stamped into installed_for so a consent receipt + a drift event reference what the user agreed to. */
const CONSENT_COPY_VERSION = 'cpb-consent-v1';

/** MOCK-CONNECT-PARITY P5b — per-kind SIGNED webhook builders: the REAL
 *  verifier (adapters/<kind>/webhook.ts) must accept the delivery. Stripe is
 *  the shipped reference (provider-cloud/webhooks.ts); extend per kind as
 *  scenarios need them. The secret clears registerWebhookSecret's ≥16-char floor. */
const MOCK_WEBHOOK_SIGNING_SECRET = 'whsec_mock_provider_cloud_signing_secret';
const MOCK_WEBHOOK_BUILDERS: Partial<Record<ConnectorKind, (event: Record<string, unknown>) => SimulatedWebhook>> = {
  stripe: (event) => buildStripeWebhook(event, MOCK_WEBHOOK_SIGNING_SECRET, Math.floor(Date.now() / 1000)),
};

/** The single no-usable-binding 404 shape. CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING
 *  §1.4 / D-CPBH-13 — an AGENT-facing foreign-personal mismatch collapses to EXACTLY
 *  this so an agent cannot learn that a colleague connected a personal account of the
 *  kind (anti-enumeration). Keep it the one source of the shape so the no-binding and
 *  collapsed-mismatch responses are byte-identical. */
export function noBinding(res: Response): void {
  res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'no connection available for this action', res.req.path, { code: 'binding-not-found' }));
}

/** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-12 — redact the OWNER of personal bindings
 *  from an AGENT's connector list. A (possibly prompt-injected) agent must not be able to
 *  enumerate WHO connected a personal account or WHICH account it is. The kind/status survive so
 *  the `<kind>_action` tool still registers from the boot fetch (dispatch resolves the right
 *  binding by the trusted X-Waker-Assertion — authoritative, so the surface being coarse is never
 *  unsafe). A redacted personal row is indistinguishable from a workspace-shared one to the agent.
 *  Workspace-shared bindings (boundPrincipalId === null) pass through unchanged; HUMANS get the
 *  full list (they manage their own via /me; an admin may VIEW members' bindings). */
export function redactPersonalBindingsForAgent(rows: ConnectorBindingRow[]): ConnectorBindingRow[] {
  // Redact ONLY rows with a real (truthy) personal owner; a workspace-shared binding
  // (boundPrincipalId null/absent) passes through untouched.
  return rows.map((b) =>
    b.boundPrincipalId
      ? { ...b, boundPrincipalId: null, installedFor: null, createdByPrincipalId: '', label: null }
      : b,
  );
}

/** Map a FAILED ConnectionResolver outcome → HTTP (CONNECTOR-PRINCIPAL-BINDING-LIVE-
 *  HARDENING §1.4). Agent vs human differ ONLY on the mismatch (anti-enumeration). */
export function mapResolveError(
  res: Response,
  outcome: Extract<ResolveOutcome, { ok: false }>,
  principalType: 'human' | 'agent',
): void {
  switch (outcome.code) {
    case 'connection_ambiguous':
      // >1 personal account of this kind, none defaulted — the caller re-invokes with
      // an explicit account (multi-account, §5 / D-CPBH-15). 409 + the labels to pick.
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(409).json({
        type: 'connection-ambiguous',
        title: 'Conflict',
        status: 409,
        detail: 'multiple personal connections of this kind are connected — specify which account',
        code: 'connection-ambiguous',
        labels: outcome.labels ?? [],
      });
      return;
    case 'connection_not_active':
      res.status(410).json(ApiResponse.problemDetails('connection-not-active', 'Gone', 410, outcome.detail, res.req.path, { code: 'connection-not-active' }));
      return;
    case 'principal_binding_mismatch':
      // The kind exists only as a DIFFERENT member's personal binding. A human who
      // named it gets the honest 403; an agent gets the no-binding shape (anti-enum).
      if (principalType === 'agent') return noBinding(res);
      res.status(403).json(ApiResponse.problemDetails('principal-binding-mismatch', 'Forbidden', 403, 'this connection belongs to another member', res.req.path, { code: 'principal-binding-mismatch' }));
      return;
    case 'binding_required':
    default:
      noBinding(res);
      return;
  }
}

/** D-AP-25 self-scope, enforced SERVER-SIDE for grant/mandate listing. An AGENT
 *  is pinned to its OWN principal (req.principal.id — the identity.principals.id
 *  the dispatcher consumes grants/mandates against), so any client-supplied
 *  ?requesterId is ignored and an agent calling the API directly cannot enumerate
 *  another agent's authorities. A HUMAN operator may scope to one principal via
 *  ?requesterId, or omit it to see every authority in the workspace. */
function scopeRequesterId(req: AuthedReq): string | undefined {
  if (req.principal?.type === 'agent') return req.principal.id;
  return typeof req.query.requesterId === 'string' ? req.query.requesterId : undefined;
}

/** HTML-escape an untrusted string before interpolating it into the callback
 *  page. `kind` rides in from the route path and `detail` carries provider error
 *  text, so both are attacker-influenceable on this PUBLIC (unauthenticated)
 *  route — they MUST be escaped, not inlined raw. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** HTML response for the OAuth callback. The callback runs in the popup
 *  opened by IntegrationsIndex.tsx, so the user sees this page — JSON +
 *  problem+json shapes are noise here. Page posts a message to the opener
 *  so the parent bindings list refetches immediately, then closes itself.
 *  `kind`/`detail` are untrusted (path param + provider error text) on a public
 *  route, so every interpolation point is HTML-escaped; the postMessage payload
 *  is JSON with `<` sequences neutralized so the data can't break out of the
 *  inline <script>, and its target origin is pinned to the app URL. */
function callbackPage(opts: {
  kind: string;
  status: 'connected' | 'error';
  title: string;
  detail: string;
}): string {
  const heading = opts.status === 'connected' ? `Connected to ${escapeHtml(opts.kind)}` : `Could not connect to ${escapeHtml(opts.kind)}`;
  const colour = opts.status === 'connected' ? '#22c55e' : '#ef4444';
  // Neutralize `</script>` / `<!--` breakout sequences in the JSON literal so
  // attacker-controlled fields (kind/detail) can't escape the inline <script>.
  const payload = JSON.stringify({ source: 'nomik-oauth-callback', ...opts })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  // Pin the postMessage target to the app origin (not '*') so the callback
  // payload is only ever delivered to our own opener window.
  const appOrigin = JSON.stringify(liveEnv.appUrl());
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${heading}</title>
<style>
  :root { color-scheme: dark; }
  html, body { height: 100%; margin: 0; background: #0b0d12; color: #e7e9ee;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
  body { display: grid; place-items: center; padding: 24px; }
  .card { max-width: 420px; text-align: center; }
  .pip { width: 12px; height: 12px; border-radius: 999px; display: inline-block;
    background: ${colour}; margin-right: 8px; vertical-align: middle; }
  h1 { font-size: 18px; font-weight: 600; margin: 12px 0 8px; }
  p { font-size: 14px; color: #9aa0aa; margin: 0 0 16px; line-height: 1.5; }
  .hint { font-size: 12px; color: #6b7280; }
</style>
</head>
<body>
<div class="card">
  <div><span class="pip"></span><strong>${opts.status === 'connected' ? 'Success' : 'Failed'}</strong></div>
  <h1>${heading}</h1>
  <p>${escapeHtml(opts.detail)}</p>
  <p class="hint">This window will close automatically.</p>
</div>
<script>
  try { if (window.opener) window.opener.postMessage(${payload}, ${appOrigin}); } catch (_) {}
  setTimeout(function () { try { window.close(); } catch (_) {} }, 1200);
</script>
</body>
</html>`;
}

function callbackError(res: Response, status: number, kind: string, detail: string): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.status(status).send(callbackPage({ kind, status: 'error', title: 'Failed', detail }));
}

/** Per-connector cache of the JSON-Schema-converted action catalog. The
 *  Connector object is frozen at module load so a WeakMap keyed on it
 *  caches forever — first request pays the zod→JSON Schema cost, every
 *  subsequent request is a Map lookup. */
const ACTION_CATALOG_CACHE = new WeakMap<
  object,
  Array<{ name: string; description: string; inputSchema: unknown }>
>();

function catalogActionsFor(connector: { actions?: ReadonlyArray<{ name: string; description: string; inputSchema: unknown }> }): Array<{ name: string; description: string; inputSchema: unknown }> {
  const cached = ACTION_CATALOG_CACHE.get(connector);
  if (cached) return cached;
  // Same lazy-require trick as listConnectorActions — zod-to-json-schema's
  // generics combined with our action union trip TS2589; runtime is fine.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { zodToJsonSchema } = require('zod-to-json-schema') as { zodToJsonSchema: (schema: unknown, opts?: unknown) => unknown };
  const out = (connector.actions ?? []).map((a) => ({
    name: a.name,
    description: a.description,
    inputSchema: zodToJsonSchema(a.inputSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
  }));
  ACTION_CATALOG_CACHE.set(connector, out);
  return out;
}

// CONNECTOR-PRINCIPAL-BINDING §7.3 / D-CPB-18 — the server-trusted acting-principal resolver moved
// to a shared leaf (./actingPrincipal, imported above) so the agenda write-back reuses the SAME
// (workspace, agent)-binding checks — one keystone, no drift. Re-exported for back-compat.
export { resolveActingPrincipal, type ActingPrincipalReq };

export class ConnectorsController {
  constructor(
    private readonly db: Database,
    private readonly connectorRepo: ConnectorRepository,
    private readonly automationRepo: AutomationRepository,
    // Optional so legacy test harnesses that construct the controller directly
    // keep compiling; production wiring (ConnectorsModule + server.ts) always
    // passes the shared instance. When null, audit emits become no-ops via
    // `this.audit?.emit(...)` — the primary operation is not affected.
    private readonly audit?: AuditLogService,
    // PR3 — fires `t.<wsId>.connector.activated` after a successful binding
    // insert. Optional + best-effort: a missing publisher (or NATS hiccup)
    // never blocks the createConnection 201; the periodic
    // StuckAgentReconciler is the backstop.
    private readonly activationPublisher?: { publish(event: { workspaceId: string; bindingId: string; kind: string; authMode: string; tierDetected?: string }): Promise<void> },
    // ACTION-APPROVAL-GATE.md P3 — wakes the requester agent + posts a channel
    // receipt when a held action is resolved. Optional + best-effort (pool-mode
    // only); a missing notifier never blocks the resolve.
    private readonly approvalNotifier?: {
      notifyResolved(record: import('@nomik/platform').ApprovalRecord): Promise<void>;
      /** NDB-0 — announce a freshly-raised PG approval (pending transition). */
      notifyRequested(record: import('@nomik/platform').ApprovalRecord): Promise<void>;
      /** NDB-0 — announce a requester-retracted approval (transition-only). */
      notifyCancelled(record: import('@nomik/platform').ApprovalRecord): Promise<void>;
    },
    // Fires `t.<wsId>.connector.revoked` after a successful binding revoke.
    // Sibling to activationPublisher; the mcp-agent-server's
    // connectors-registry subscribes to both so the MCP tools list refreshes
    // mid-session when an operator activates or revokes a binding. Optional
    // + best-effort: a missing publisher never blocks the revoke 200.
    private readonly revocationPublisher?: { publish(event: { workspaceId: string; bindingId: string; kind: string }): Promise<void> },
    // GOVERNANCE — alerts the operator when an agent pays autonomously under a
    // mandate (money.spent → in-app inbox). Optional + best-effort; a missing
    // publisher (or NATS hiccup) never affects the payment or the dispatch result.
    private readonly mandateSpendPublisher?: { publish(workspaceId: string, spend: MandateSpend): Promise<void> },
    // SOTA hire path — drives an agent.hire approval to its terminal PG state SYNCHRONOUSLY on
    // resolve (carrying-out → s2s provision → executed/failed), so the agent is created on the
    // operator's click and the card animates from one source of truth. Optional: when absent (no
    // NATS pool / no runtime peer), the resolve still flips the row and the runtime-api
    // HireMaterializer NATS fallback provisions it eventually.
    private readonly hireResolver?: {
      resolve(record: import('@nomik/platform').ApprovalRecord, decision: 'approve' | 'deny'): Promise<import('@nomik/platform').ApprovalRecord>;
    },
    // NOTIFICATION-ENGINE — when an agent's connector action fails because the
    // connector isn't connected (or its access expired), surface a real
    // notification asking the operator to connect it (the "user integration"
    // signal). In-process funnel — same `ingestEvent` the WS8 subscriber + broker
    // use. Optional + best-effort: a missing ingester or a failed emit never
    // affects the dispatch result the agent receives. Dedup keeps a retry loop
    // from spamming (one notification per kind per day).
    private readonly notificationsIngest?: {
      ingestEvent(event: import('@nomik/platform/events').EventEnvelope, eventRef: string, payload?: unknown): Promise<unknown>;
    },
  ) {}

  // Resolve the human principal row id for the JWT user. The `*_principal_id`

  // Audit emit helper for denied/error paths. The success paths emit inline so
  // their ctx shape (bindingId, kind, authMode, tierDetected) is grep-able next
  // to the res.status(201) call. Denied/error paths share this shape: a `reason`
  // string + whatever locals are in scope. Skips silently when req.ctx is
  // missing (the request hadn't reached the workspaceContext middleware — e.g.,
  // 401 paths — and there's no workspace to audit against). The audit emit
  // itself is best-effort (AuditLogService.emit swallows DB errors), so a
  // failing audit row never breaks the primary response.
  private auditEvent(
    req: AuthedReq,
    primitive: string,
    ctx: Record<string, unknown>,
    outcome: 'denied' | 'error',
    principalId: string | null = null,
  ): void {
    if (!req.ctx) return;
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive,
      ctx,
      outcome,
    });
  }

  /** Persist the WhatsApp Tech-Provider (Model A) routing entry so the
   *  app-level receiver (/v1/webhooks/whatsapp) can map an inbound
   *  phone_number_id back to this tenant. Best-effort: a routing failure
   *  leaves the binding fully usable for outbound actions + Model B
   *  (per-binding inbound); only Model A inbound to this number degrades, and
   *  a re-connect repairs it. Surfaced as an audit-error so it's visible. */
  private async persistWhatsappRouting(
    req: AuthedReq,
    bindingId: string,
    phoneNumberId: string | null,
    opts: { displayPhoneNumber?: string | null; wabaId?: string | null } = {},
  ): Promise<void> {
    if (!phoneNumberId || !req.ctx) return;
    try {
      await this.connectorRepo.upsertWhatsappRouting({
        phoneNumberId,
        workspaceId: req.ctx.workspaceId,
        bindingId,
        displayPhoneNumber: opts.displayPhoneNumber ?? null,
        wabaId: opts.wabaId ?? null,
      });
    } catch (err) {
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_CREATE,
        { kind: 'whatsapp', bindingId, reason: 'whatsapp-routing-upsert-failed', providerError: (err as Error).message ?? '' },
        'error');
    }
  }

  // ── Catalog ────────────────────────────────────────────────────────────────
  async listCatalog(_req: AuthedReq, res: Response): Promise<void> {
    // `inbound` is the receiver-surface gate the console-web Triggers button
    // hangs off — derived from webhooks/dispatcher's HANDLERS map so adding a
    // connector with a webhook adapter automatically flips this true without
    // a catalog-side switch.
    //
    // `actions` is the Tier 1.2 (P7) action catalog — name + description +
    // JSON-Schema-shaped inputSchema per action. mcp-agent-server's
    // connectors-registry hot-load iterates this to register `<kind>.<action>`
    // MCP tools on session start. Workflow editor + console UI also read
    // from here so the schema is the single source of truth.
    //
    // We convert zod → JSON Schema lazily (per-connector cache via the
    // module-level WeakMap below) so the catalog endpoint stays a hot path
    // even with 31 connectors × ~8 actions × non-trivial zod trees.
    const inboundKinds = new Set(listInboundCapableKinds());
    // Phase 3 (Connector Plane, 2026-05-31) — surface `capabilities` (intent tags) +
    // `aliases` (user-friendly names that resolve to this kind) on each catalog row.
    // The agent surface uses them to (1) intent-match free-text needs and (2) accept
    // `kind:"gmail"` without an "unknown kind" error round-trip (resolves to
    // google_workspace transparently). Both arrays come from capabilities.ts.
    const items = listConnectors().map((c) => ({
      kind: c.kind,
      displayName: c.displayName,
      authModes: c.authModes,
      scopes: c.oauth?.scopes ?? [],
      // `configured` answers the FE's question "will Connect work?", not "are real
      // OAuth env creds present" — in a MOCK_PROVIDER_CLOUD env the simulated
      // token endpoint makes the flow work end-to-end, so the ConnectMethodSheet
      // must light up (MOCK-CONNECT-PARITY P1; it disables OAuth on configured:false).
      configured: isOAuthConfigured(c) || isMockOAuthConnectable(c.kind),
      inbound: inboundKinds.has(c.kind),
      // Brand metadata (brandMeta.ts) — the FE groups every connector by `category`
      // (no longer dumping the ~700 marketplace kinds in "Other") and renders the
      // brand's favicon from `brandDomain` as the logo for kinds no icon set carries.
      category: categoryForKind(c.kind),
      brandDomain: brandDomainForKind(c.kind),
      capabilities: getCapabilities(c.kind),
      aliases: getAliases(c.kind),
      // CONNECTOR-PLANE-V2 §5 — flatten the capability synonyms onto each row so the agent-side
      // ranker can match free-text intent ("look up a customer" → crm-declaring kinds) without
      // a transformer embedding runtime. ~5-15 strings per kind; negligible payload cost.
      synonyms: getSynonymsForKind(c.kind),
      // CONNECTOR-PLANE-V2 §4 — operator-curated eager actions; the MCP-side projection uses
      // this to decide which actions get their OWN top-level tool alongside the umbrella.
      eagerActions: c.eagerActions ?? [],
      actions: catalogActionsFor(c),
    }));
    res.json(ApiResponse.success({ connectors: items }));
  }

  /** GET /v1/workspaces/:id/connectors/:kind/actions
   *  Returns the action catalog for a connector with each action's input
   *  schema converted from Zod -> JSON Schema. Powers the workflow editor's
   *  connector_action step config (auto-form from the action schema).
   *  Unauthenticated catalog (no binding required) — the actions and their
   *  shapes are public info; a workflow author needs to know what's
   *  callable BEFORE they connect. */
  async listConnectorActions(req: AuthedReq, res: Response): Promise<void> {
    // Agent-callable (Class A) — the squad MCP's loadConnectorActions calls this
    // during hot-load to register <kind>.<action> dynamic tools.
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const kind = String(req.params.kind || '');
    if (!kind) { res.status(400).json(ApiResponse.problemDetails('kind-required', 'Bad Request', 400, 'connector kind required', req.path)); return; }
    const connector = getConnector(kind as ConnectorKind);
    if (!connector) { res.status(404).json(ApiResponse.problemDetails('connector-not-found', 'Not Found', 404, `unknown connector kind: ${kind}`, req.path)); return; }
    // Lazy-require to keep the dep out of the controller's module-load
    // graph (this endpoint isn't on the hot path). Cast through `any` for
    // the call site — zod-to-json-schema's generics combined with Zod's
    // recursive types trip TS2589 ("type instantiation excessively deep")
    // when fed our union of action schemas; the runtime conversion is
    // unaffected.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { zodToJsonSchema } = require('zod-to-json-schema') as { zodToJsonSchema: (schema: unknown, opts?: unknown) => unknown };
    const actions = (connector.actions ?? []).map((a) => ({
      name: a.name,
      description: a.description,
      inputSchema: zodToJsonSchema(a.inputSchema, { target: 'jsonSchema7', $refStrategy: 'none' }),
    }));
    // CONNECTOR-PLANE-V2 §4 — surface `eagerActions` so the MCP hot-load can register
    // the operator-curated allowlist as top-level tools (alongside the kind-wide umbrella).
    res.json(ApiResponse.success({
      kind: connector.kind,
      displayName: connector.displayName,
      actions,
      eagerActions: connector.eagerActions ?? [],
    }));
  }

  // ── Bindings ───────────────────────────────────────────────────────────────
  async listBindings(req: AuthedReq, res: Response): Promise<void> {
    // Read-only listing — agent-callable so the squad MCP's connector_binding_list tool can answer
    // "what's connected in this workspace?" without inferring from its dynamic tool catalog
    // (which may lag a recent connect if loadConnectorActions hasn't re-run yet).
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const allRows = await this.connectorRepo.listForWorkspace();
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-12 — this endpoint is the agent's boot
    // tool-surface fetch (mcp-agent-server hot-load) AND the connector_binding_list tool. For an
    // AGENT caller, redact the OWNER of personal bindings so it can't enumerate which colleagues
    // connected personal accounts (the kind survives so the tool still registers; dispatch is
    // authoritative). Humans see the full list.
    const rows = req.principal.type === 'agent' ? redactPersonalBindingsForAgent(allRows) : allRows;
    // WS-CONNECTORS-MARKETPLACE §7 — optional `?status=<status>` filter so the
    // mcp-agent-server action-registry hot-load can fetch only `active`
    // bindings at session start. Validates against BINDING_STATUSES so a
    // typo is caught at the API boundary, not silently returning everything.
    // Empty/missing status preserves the existing full-list behavior.
    const statusFilter = typeof req.query.status === 'string' ? req.query.status : '';
    const validStatuses = ['pending', 'active', 'revoked', 'broken'] as const;
    if (statusFilter && !(validStatuses as readonly string[]).includes(statusFilter)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-status', 'Bad Request', 400, `status must be one of: ${validStatuses.join(', ')}`, req.path)); return;
    }
    const filtered = statusFilter ? rows.filter((b) => b.status === statusFilter) : rows;
    // Project the operator-chosen NON-SECRET model config (id / friendly label /
    // engine) back onto editable-LLM bindings (custom_llm / self_hosted /
    // azure_openai) so the console's agent "Runs on" picker can list a custom
    // endpoint's model(s). Human callers only — the agent boot hot-load above
    // never needs it, and this keeps the per-binding vault decrypt off the
    // agent's session-start path.
    const enriched = req.principal.type === 'human'
      ? await this.enrichEditableLlmModels(req.ctx.workspaceId, filtered)
      : filtered;
    res.json(ApiResponse.success({ bindings: enriched }));
  }

  // next-UX P4 (frame 14) — the agent REACH matrix: GET /v1/workspaces/:id/agents/:agentId/reach.
  // Derived from the workspace's connector bindings + the ConnectionResolver fail-closed rule (no
  // new table, no parallel display): workspace-shared kinds are reachable; personal-only kinds are
  // unreachable to autonomous agents. The :agentId pins the surface (agent detail) — native reach
  // is workspace-derived (identical for every native agent); external-agent `granted_tools` narrowing
  // is the later external sub-slice. Read-only, member-scoped, agent-callable (like listBindings).
  async reach(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const rows = await this.connectorRepo.listForWorkspace();
    const matrix = buildReachMatrix(rows.map((r) => ({ kind: r.kind, status: r.status, boundPrincipalId: r.boundPrincipalId })));
    res.json(ApiResponse.success({ reach: matrix }));
  }

  /** Editable-LLM bindings store their model id, friendly label, and engine in
   *  the encrypted vault payload alongside the api key — only the key is a
   *  secret, but they were vaulted together for one wire shape. The agent-create
   *  picker needs the model id + label to offer a custom endpoint's model(s), so
   *  decrypt and project just those NON-SECRET fields (never the api key) onto
   *  each row. Best-effort: a decrypt/parse failure leaves the row unenriched. */
  private async enrichEditableLlmModels(
    workspaceId: string,
    rows: ConnectorBindingRow[],
  ): Promise<Array<ConnectorBindingRow & { model?: string; modelLabel?: string; engine?: string }>> {
    const editable = rows.filter(
      (r) => r.status === 'active' && r.credentialsVaultRef && llmDescriptor(r.kind)?.editable?.includes('model'),
    );
    if (editable.length === 0) return rows;
    const refs = editable.map((r) => r.credentialsVaultRef as string);
    const ct = await this.db.query<{ key_name: string; ciphertext: string }>(
      `SELECT key_name, ciphertext FROM workspace.vault_secrets
         WHERE workspace_id = $1 AND key_name = ANY($2::text[])`,
      [workspaceId, refs],
    );
    const byKey = new Map(ct.rows.map((r) => [r.key_name, r.ciphertext]));
    const extras = new Map<string, { model?: string; modelLabel?: string; engine?: string }>();
    for (const r of editable) {
      const cipher = byKey.get(r.credentialsVaultRef as string);
      if (!cipher) continue;
      try {
        const obj = JSON.parse(decryptSecret(cipher, workspaceId)) as Record<string, unknown>;
        const pick = (k: string): string | undefined =>
          typeof obj[k] === 'string' && (obj[k] as string).trim() ? (obj[k] as string).trim() : undefined;
        const model = pick('model');
        const modelLabel = pick('modelLabel');
        const engine = pick('engine');
        if (model || modelLabel || engine) extras.set(r.id, { model, modelLabel, engine });
      } catch {
        // Not JSON / decrypt failed — leave this row unenriched.
      }
    }
    if (extras.size === 0) return rows;
    return rows.map((r) => (extras.has(r.id) ? { ...r, ...extras.get(r.id) } : r));
  }

  // ── CONNECTOR-PRINCIPAL-BINDING §11.1 / §11.5 — the cross-workspace `/me` surface ──────────────
  // These two routes are USER-scoped, not workspace-scoped: a human manages THEIR OWN personal
  // connector bindings across every workspace they belong to, from their account page. They mount
  // WITHOUT the `scoped` (workspaceContext) middleware, so the repo reaches across workspaces via the
  // superuser client, filtering strictly by the caller's principal id (never a shared binding, never
  // another member's). humanOnly at the route boundary — agents have no "my account" surface.

  /** GET /v1/me/connections — list the signed-in human's personal bindings across all workspaces. */
  async listPersonalConnections(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const rows = await this.connectorRepo.listPersonalForPrincipal(req.principal.id);
    res.json(ApiResponse.success({ connections: rows }));
  }

  /** DELETE /v1/me/connections/:bindingId — the viewer disconnects one of their own personal
   *  bindings (ownership enforced in SQL). Publishes the per-workspace revocation so live agent
   *  sessions drop the connector's tools; audits the act under the workspace the binding lived in. */
  async disconnectPersonalConnection(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const bindingId = req.params.bindingId;
    if (!bindingId) { res.status(400).json(ApiResponse.problemDetails('binding-required', 'Bad Request', 400, 'binding id required', req.path)); return; }
    const principalId = req.principal.id;
    const row = await this.connectorRepo.revokePersonalBindingOwnedBy(bindingId, principalId);
    if (!row) {
      // Not found, already revoked, OR not owned by the caller — all collapse to 404 so a viewer
      // cannot probe whether a given binding id exists / belongs to another member.
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'personal connection not found', req.path)); return;
    }
    void this.audit?.emit({
      workspaceId: row.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_REVOKE,
      ctx: { bindingId: row.id, kind: row.kind, scope: 'principal', source: 'me_disconnect' },
    });
    void this.revocationPublisher?.publish({ workspaceId: row.workspaceId, bindingId: row.id, kind: row.kind });
    res.json(ApiResponse.success({ disconnected: { id: row.id, kind: row.kind, workspaceId: row.workspaceId } }));
  }

  /** POST /v1/workspaces/:id/connectors/:kind/connections
   *  Paste-an-API-key flow for LLM kinds (and any future non-OAuth connector
   *  that submits a credential server-side rather than via redirect).
   *
   *  Server-side flow:
   *    1) zod-validate the wire shape.
   *    2) Look up the connector — 400 if `kind` isn't registered.
   *    3) Check `authMode ∈ connector.authModes` — 409 mode-not-allowed
   *       (structural ToS guardrail per D52; banned modes like
   *       anthropic+subscription get rejected here).
   *    4) Live test-call (D57). Fail closed on `invalid_credential`,
   *       `provider_unreachable`, `rate_limited` → 412 with the failure
   *       reason + the provider's own error text inline. No vault write.
   *    5) Encrypt the payload to the vault, AAD-bound to workspaceId. Insert
   *       the binding row directly in 'active' state (repo.insert auto-
   *       stamps last_validated_at when status='active'). The vault key_name
   *       follows the existing `connector:<kind>:<bindingId>` convention.
   *    6) Return the new binding row.
   *
   *  The partial unique index on (workspace_id, kind, auth_mode) WHERE
   *  status='active' (migration 101) handles the duplicate case — re-pasting
   *  a key for the same (workspace, kind, mode) when an active binding
   *  already exists returns 409 from the DB layer. Caller's UX should
   *  revoke + re-create explicitly (matches the OAuth re-connect pattern). */
  async createConnection(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) {
      res.status(400).json(ApiResponse.problemDetails('unknown-connector', 'Bad Request', 400, `unknown connector kind: ${req.params.kind}`, req.path)); return;
    }
    const kind: ConnectorKind = kindParse.data;
    const bodyParse = CreateConnectionBodySchema.safeParse(req.body);
    if (!bodyParse.success) {
      res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Validation Failed', 422, bodyParse.error.message, req.path)); return;
    }
    const { authMode } = bodyParse.data;
    // MOCK-CONNECT-PARITY P4 — in a mock-cloud env the pasted credential is
    // replaced with the kind's ~ws~-marked mock credential BEFORE validation +
    // vaulting: the D57 live test-call then runs against the simulator with a
    // properly-scoped token, and the vaulted credential scopes the world
    // per-workspace (a verbatim paste has no tenancy marker → every simulator
    // call would fall to the shared __default__ world). LLM kinds have no
    // simulator (mockCredentialFor → null ⇒ isMockConnectable false), so real
    // engine keys (DeepSeek et al.) flow untouched.
    const payload = authMode === 'api_key' && isMockConnectable(kind)
      ? (mockCredentialFor(kind, req.ctx.workspaceId) as Record<string, unknown>)
      : bodyParse.data.payload;

    const connector = getConnector(kind);
    if (!connector) {
      res.status(400).json(ApiResponse.problemDetails('connector-not-registered', 'Bad Request', 400, `connector ${kind} has no registered handler`, req.path)); return;
    }
    if (!connector.authModes.includes(authMode)) {
      // The structural ToS guardrail. Banned modes (e.g., anthropic+subscription
      // or google+subscription) get rejected here because the connector's
      // authModes whitelist doesn't include them. No subscription handler
      // exists in the codebase for those kinds — impossible by code, not just
      // by UI hide.
      //
      // Audit as denied — D52 violation attempts are security-relevant: it's
      // a hand-rolled API call from someone who bypassed the UI's mode picker.
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_CREATE,
        { kind, authMode, reason: 'mode-not-allowed', d52: true }, 'denied');
      res.status(409).json(ApiResponse.problemDetails(
        'mode-not-allowed',
        'Conflict',
        409,
        `connector ${kind} does not support auth mode '${authMode}' (supported: ${connector.authModes.join(', ')})`,
        req.path,
      ));
      return;
    }

    // Per-kind validator — three families:
    //   1. LLM kinds (anthropic/openai/google) — api_key validation via
    //      validateLlmCredential (live GET /v1/models test-call).
    //   2. Marketplace api_key kinds (twilio/vapi/whatsapp) — api_key
    //      validation via validateMarketplaceCredential per the provider's
    //      cheapest auth-validating endpoint.
    //   3. OAuth-only kinds (stripe/slack/github + the 8 SaaS marketplace
    //      connectors) — paste flow not supported; use the OAuth start
    //      route instead.
    // D57: validate-on-write — failure → 412 + no DB writes; the per-validator
    // failure reasons all map to typed Problem responses below.
    const llmDesc = llmDescriptor(kind);
    const isLlmKind = !!llmDesc;
    // Each LLM provider has a fixed compat baseURL in the descriptor (e.g.
    // DeepSeek's anthropic endpoint, Groq's openai endpoint) — inject it here
    // (before validation + vaulting) so the user only pastes an api_key. The
    // validator test-calls that endpoint, and `JSON.stringify(payload)` below
    // carries baseURL into the vault so runtime-api's getProviderConfig returns
    // it at session boot. Editable providers (azure_openai/self_hosted/custom_llm)
    // supply their own baseURL/model/engine in the payload — never overwrite those.
    if (llmDesc && authMode === 'api_key' && llmDesc.baseURL && !payload.baseURL) {
      payload.baseURL = llmDesc.baseURL;
    }
    type ValidationResult =
      | { ok: true; tierDetected?: string }
      | { ok: false; reason: string; providerError?: string };
    let validation: ValidationResult;
    if (isLlmKind) {
      validation = await validateLlmCredential({ kind, authMode, payload });
    } else if (authMode === 'api_key' && isMarketplaceApiKeyKind(kind)) {
      // authMode guard: notion is the first kind that is BOTH oauth AND api_key — its
      // oauth path must fall through to the 501 "use the OAuth start route" branch, not
      // get marketplace-validated as if a key were pasted. (api_key-only marketplace
      // kinds always reach here with authMode==='api_key', so the guard is a no-op for them.)
      validation = await validateMarketplaceCredential({ kind, payload });
    } else {
      res.status(501).json(ApiResponse.problemDetails('paste-not-supported', 'Not Implemented', 501,
        `connector ${kind} requires the OAuth flow — use POST /connectors/${kind}/oauth/start`, req.path)); return;
    }
    if (!validation.ok) {
      const status = validation.reason === 'not_supported_yet' ? 501 : 412;
      // D57 fail-closed — invalid_credential is the meaningful security event
      // (someone tried a bad key, possibly stolen/rotated). Other reasons are
      // upstream/provider-side issues; audit them as `error` rather than denied
      // so the timeline distinguishes credential-attack signal from provider
      // outages.
      const outcome: 'denied' | 'error' = validation.reason === 'invalid_credential' ? 'denied' : 'error';
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_CREATE,
        { kind, authMode, reason: validation.reason }, outcome);
      res.status(status).json(ApiResponse.problemDetails(
        validation.reason,
        status === 501 ? 'Not Implemented' : 'Precondition Failed',
        status,
        validation.providerError ?? `validation failed: ${validation.reason}`,
        req.path,
      ));
      return;
    }

    // Encrypt the credential payload into the vault. The payload object
    // (rather than the raw apiKey string) is JSON-encoded so future modes
    // that need richer payloads can extend it without changing the wire
    // format here. AAD = workspaceId so a copied ciphertext can't decrypt
    // under another tenant.
    const wireSecret = JSON.stringify(payload);
    const ciphertext = encryptSecret(wireSecret, req.ctx.workspaceId);

    // Generate a UUID upfront so the vault row's key_name can reference the
    // binding's id without a two-step (insert binding → know id → write
    // vault → update binding). The DB layer accepts client-generated UUIDs
    // for the binding's id column.
    const bindingId = (typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : await this.fallbackUuid();
    const keyName = `connector:${kind}:${bindingId}`;
    const principalId = req.principal.id;

    // Write vault first so a binding row never points at a missing
    // ciphertext. On_conflict_update lets a re-paste path (after a revoke)
    // overwrite cleanly.
    await this.db.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, key_name)
         DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
      [req.ctx.workspaceId, keyName, ciphertext, principalId],
    );

    let row;
    try {
      row = await this.connectorRepo.insert({
        workspaceId: req.ctx.workspaceId,
        kind,
        authMode: authMode as AuthMethod,
        status: 'active',
        credentialsVaultRef: keyName,
        createdByPrincipalId: principalId,
        tierDetected: validation.tierDetected,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      // Duplicate active binding for (workspace, kind, auth_mode) — the
      // partial unique index from migration 101.
      if (/uniq_connector_binding_active/.test(msg)) {
        this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_CREATE,
          { kind, authMode, reason: 'binding-already-active' }, 'denied', principalId);
        res.status(409).json(ApiResponse.problemDetails(
          'binding-already-active',
          'Conflict',
          409,
          `an active ${kind}/${authMode} binding already exists; revoke it first`,
          req.path,
        ));
        return;
      }
      throw err;
    }

    await this.linkVaultToBinding(req.ctx.workspaceId, keyName, row.id); // D-CPBH-8

    // ctx is intentionally narrow — bindingId + kind + authMode + tierDetected.
    // NEVER include `payload`, `apiKey`, ciphertext, or the vault key_name's
    // secret half. The audit row is access-control evidence, not a payload log.
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_CREATE,
      ctx: { bindingId: row.id, kind, authMode, tierDetected: validation.tierDetected ?? null },
    });

    // WhatsApp Model A — index the pasted phone_number_id so app-level inbound
    // routes to this tenant. api_key payload shape is { accessToken, phoneNumberId }.
    if (kind === 'whatsapp') {
      const phoneNumberId = typeof payload.phoneNumberId === 'string' ? payload.phoneNumberId : null;
      await this.persistWhatsappRouting(req, row.id, phoneNumberId);
    }

    // PR3 — fire connector.activated so agents-api's StuckAgentReviver
    // automatically retries every fleet-dormant agent in this workspace.
    // Fire-and-forget; publish failures log only.
    void this.activationPublisher?.publish({
      workspaceId: req.ctx.workspaceId,
      bindingId: row.id,
      kind,
      authMode,
      tierDetected: validation.tierDetected,
    });

    res.status(201).json(ApiResponse.success({ binding: row }));
  }

  // ── BROWSER-CONTROL T1.1 — programmatic provisioning from the browser broker ─────────
  //
  // POST /v1/connectors/_s2s/provision (requireServiceAuth('runtime-api')). An agent drove a
  // browser to mint a credential; the broker captured it under gate approval and runtime-api
  // forwarded it here over s2s — the secret NEVER passed through the agent/model. We persist it
  // as a normal api_key binding of the PROVIDER kind: the browser is only the provisioning
  // mechanism; the resulting binding is consumed exactly like a pasted key.
  //
  // Security posture:
  //   - Authorizes off the TOKEN, not the body: workspaceId + the owning agent principal come
  //     from the VERIFIED s2s claims (runtime-api bound them at mint; a mismatched/absent claim
  //     is a 403). The body carries only {kind, authMode, secret}.
  //   - The secret is validated (D57 validate-on-write — a captured value must be a REAL
  //     credential or we don't bind it) then vaulted (AES-GCM, workspace AAD). It is NEVER logged
  //     and the response NEVER echoes the provider's error text (it can contain the secret) —
  //     only a coarse reason code travels back.
  //   - Returns a FLAT {ok, binding:{id}} / {ok:false, reason} contract (the broker's capture
  //     sink + runtime-api parse it directly), not the human ApiResponse envelope.
  //
  // Deliberately mirrors createConnection's validate→vault→insert core; kept in sync by hand
  // because this path has no human req.principal/req.ctx and so cannot reuse it directly.
  async provisionViaBrowserS2s(req: Request, res: Response): Promise<void> {
    const claims = (req as ServiceAuthedRequest).servicePrincipal?.claims ?? {};
    const workspaceId = typeof claims.workspaceId === 'string' ? claims.workspaceId : '';
    const principalId = typeof claims.agentPrincipalId === 'string' ? claims.agentPrincipalId : '';
    const UUID_RE = /^[0-9a-fA-F-]{36}$/;
    if (!UUID_RE.test(workspaceId) || !principalId) {
      res.status(403).json({ ok: false, reason: 'token missing workspaceId/agentPrincipalId claim' });
      return;
    }

    const body = req.body as { kind?: unknown; authMode?: unknown; secret?: unknown } | undefined;
    const kindParse = ConnectorKindSchema.safeParse(body?.kind);
    if (!kindParse.success) { res.status(400).json({ ok: false, reason: 'unknown-connector-kind' }); return; }
    const kind = kindParse.data;
    const authMode = (typeof body?.authMode === 'string' && body.authMode ? body.authMode : 'api_key') as AuthMethod;
    const secret = typeof body?.secret === 'string' ? body.secret.trim() : '';
    if (!secret) { res.status(400).json({ ok: false, reason: 'secret-required' }); return; }

    const connector = getConnector(kind);
    if (!connector) { res.status(400).json({ ok: false, reason: 'connector-not-registered' }); return; }
    if (!connector.authModes.includes(authMode)) {
      res.status(409).json({ ok: false, reason: `mode-not-allowed (${kind} supports: ${connector.authModes.join(',')})` });
      return;
    }

    // Build the api_key payload from the captured secret + inject the LLM compat baseURL
    // (mirrors createConnection so runtime-api's getProviderConfig sees it at session boot).
    const llmDesc = llmDescriptor(kind);
    const payload: Record<string, unknown> = { apiKey: secret };
    if (llmDesc?.baseURL) payload.baseURL = llmDesc.baseURL;

    // Validate-on-write. Only api_key-shaped kinds (LLM + marketplace) have a paste validator;
    // oauth-only kinds (incl. browser_automation/browser_session) 501 — capture isn't their path.
    let validation: { ok: true; tierDetected?: string } | { ok: false; reason: string; providerError?: string };
    if (llmDesc) {
      validation = await validateLlmCredential({ kind, authMode, payload });
    } else if (authMode === 'api_key' && isMarketplaceApiKeyKind(kind)) {
      validation = await validateMarketplaceCredential({ kind, payload });
    } else {
      res.status(501).json({ ok: false, reason: `capture-not-supported (${kind}/${authMode} has no api_key validator)` });
      return;
    }
    if (!validation.ok) {
      // Coarse reason ONLY — never validation.providerError (it can echo the secret).
      res.status(412).json({ ok: false, reason: validation.reason });
      return;
    }
    const tierDetected = validation.tierDetected;

    // key_name uses a fresh nonce; row.id is DB-assigned and linked to the vault row below
    // (same two-table shape as createConnection). Workspace-scoped binding → boundPrincipalId
    // null → connectorVaultAad returns the legacy workspace AAD (matches the paste path).
    const bindingId = (typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : await this.fallbackUuid();
    const keyName = `connector:${kind}:${bindingId}`;

    let row: ConnectorBindingRow;
    try {
      row = await this.db.runInWorkspace({ workspaceId, principalId }, async () => {
        const ciphertext = encryptSecret(
          JSON.stringify(payload),
          connectorVaultAad({ workspaceId, bindingId, boundPrincipalId: null }),
        );
        await this.db.query(
          `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (workspace_id, key_name)
             DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
          [workspaceId, keyName, ciphertext, principalId],
        );
        const inserted = await this.connectorRepo.insert({
          workspaceId,
          kind,
          authMode,
          status: 'active',
          credentialsVaultRef: keyName,
          createdByPrincipalId: principalId,
          tierDetected,
        });
        await this.linkVaultToBinding(workspaceId, keyName, inserted.id); // D-CPBH-8
        return inserted;
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/uniq_connector_binding_active/.test(msg)) {
        res.status(409).json({ ok: false, reason: 'binding-already-active' });
        return;
      }
      throw err;
    }

    // Audit (no secret) + fire connector.activated so dormant agents retry — same as createConnection.
    void this.audit?.emit({
      workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_CREATE,
      ctx: { bindingId: row.id, kind, authMode, tierDetected: tierDetected ?? null, via: 'browser-capture' },
    });
    void this.activationPublisher?.publish({ workspaceId, bindingId: row.id, kind, authMode, tierDetected });

    res.status(201).json({ ok: true, binding: { id: row.id } });
  }

  // ── Mock connectors (dev/training only) ─────────────────────────────────────
  // MOCK-PROVIDER-CLOUD. Force-create an ACTIVE binding for a wire-mocked kind,
  // bypassing the OAuth/paste flow + the real validator (oauth-only kinds can't
  // paste-bind). The vaulted credential is a REAL-shaped, workspace-scoped mock
  // credential (mockCredentialFor): the REAL adapter builds its client from it and
  // runs against the provider-cloud simulator, and the `~ws~` token marker scopes
  // the simulated world to this workspace. Gated 404 unless MOCK_PROVIDER_CLOUD is
  // set → the route is invisible in production.
  async mockBind(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx || !req.principal) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const parsed = z.object({ kind: ConnectorKindSchema }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Validation Failed', 422, parsed.error.message, req.path)); return; }
    const { kind } = parsed.data;
    const workspaceId = req.ctx.workspaceId;
    // A kind carved out via PROVIDER_CLOUD_REAL_KINDS reaches the REAL provider
    // (realKinds.ts skips registering its origins with the interceptor). mockBind
    // would otherwise store a FAKE ya29.mock~ credential and return success — but
    // every subsequent API call escapes the wire mock and hits real Google with
    // that fake token → real UNAUTHENTICATED surfaced as [http_502] deep inside
    // the agent's run. Fail loud at bind time instead of silently lying: this is
    // the ONLY mock entry-point that bypassed the canonical isMockConnectable
    // predicate (which already encodes `!isRealKind`). The real connect path for
    // a carved-out kind is the OAuth consent flow, not the /mock/bind side channel.
    if (isRealKind(kind)) {
      res.status(409).json(ApiResponse.problemDetails('kind-is-real', 'Conflict', 409, `kind ${kind} is carved out to the REAL provider via PROVIDER_CLOUD_REAL_KINDS — it cannot be mock-bound (its API calls would escape the wire mock and hit the real provider with a fake token). Remove ${kind} from PROVIDER_CLOUD_REAL_KINDS to restore fully-mocked binding, or connect it via the real OAuth flow.`, req.path));
      return;
    }
    const mockCred = mockCredentialFor(kind, workspaceId);
    if (!mockCred) {
      res.status(400).json(ApiResponse.problemDetails('no-mock-provider', 'Bad Request', 400, `no wire-level simulator for kind ${kind}; available: ${providerCloudKinds().join(', ')}`, req.path));
      return;
    }
    const principalId = req.principal.id;
    const authMode: AuthMethod = 'api_key';
    const keyName = `connector:${kind}:${crypto.randomUUID()}`;
    const ciphertext = encryptSecret(JSON.stringify(mockCred), workspaceId);
    await this.db.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, key_name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
      [workspaceId, keyName, ciphertext, principalId],
    );
    let row;
    try {
      row = await this.connectorRepo.insert({
        workspaceId, kind, authMode, status: 'active', credentialsVaultRef: keyName, createdByPrincipalId: principalId,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/uniq_connector_binding_active/.test(msg)) {
        // Idempotent: a mock binding of this kind is already active — return it.
        const ex = await this.db.query<{ id: string; kind: string; auth_mode: string; status: string }>(
          `SELECT id, kind, auth_mode, status FROM workspace.connector_binding
             WHERE workspace_id = $1 AND kind = $2 AND status = 'active' LIMIT 1`,
          [workspaceId, kind],
        );
        res.status(200).json(ApiResponse.success({ binding: ex.rows[0], reused: true }));
        return;
      }
      throw err;
    }
    await this.linkVaultToBinding(workspaceId, keyName, row.id); // D-CPBH-8
    // Fire connector.activated so the runtime hot-loads the <kind>_action tools
    // mid-session (else the next session pickup). Best-effort.
    void this.activationPublisher?.publish({ workspaceId, bindingId: row.id, kind, authMode });
    res.status(201).json(ApiResponse.success({ binding: row }));
  }

  // Seed a mock connector's deterministic world (the bank ledger, the inbox, …).
  // Same process as the dispatch handler, so the seed is immediately visible.
  async mockSeed(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const parsed = z.object({
      kind: ConnectorKindSchema,
      world: z.record(z.string(), z.unknown()),
      // MOCK-CONNECT-PARITY P5a — 'patch' merges into the LIVE world (arrays
      // APPEND, other fields REPLACE) so day-2 events ("the client replied",
      // "the invoice got paid") land WITHOUT wiping the agent's own mutations.
      mode: z.enum(['replace', 'patch']).optional(),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Validation Failed', 422, parsed.error.message, req.path)); return; }
    if (parsed.data.mode === 'patch') {
      const r = patchWorld(req.ctx.workspaceId, parsed.data.kind, parsed.data.world);
      if (r === 'absent') {
        res.status(409).json(ApiResponse.problemDetails('world-not-materialized', 'Conflict', 409,
          `no live ${parsed.data.kind} world to patch — seed it first (mode omitted/'replace') or trigger any read so the default world materializes`, req.path));
        return;
      }
      res.status(200).json(ApiResponse.success({ seeded: true, kind: parsed.data.kind, mode: 'patch' }));
      return;
    }
    // Pre-seed the simulator's world for this (workspace, kind). The wire-mock
    // simulator reads it via getWorld(reqWorkspace, kind) — and reqWorkspace is
    // derived from the binding's `~ws~`-scoped mock token, the SAME workspaceId.
    seedWorld(req.ctx.workspaceId, parsed.data.kind, parsed.data.world);
    res.status(200).json(ApiResponse.success({ seeded: true, kind: parsed.data.kind, mode: 'replace' }));
  }

  /** GET /v1/workspaces/:id/connectors/mock/connectors
   *  MOCK-QA-CONSOLE — the EXHAUSTIVE connector list for the console: every
   *  kind the mock cloud simulates, with its display name, category, whether
   *  it's a rich "head" simulator vs a generic marketplace one, whether it's
   *  enabled (an active binding exists) + that binding id (for disable), and
   *  whether its world has materialized. One call drives the whole grid +
   *  enable/disable toggles. Gated 404 unless MOCK_PROVIDER_CLOUD. */
  async mockConnectors(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const headByKind = new Map(listConnectors().map((c) => [c.kind, c.displayName]));
    const mktByKind = new Map(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, d]));
    // Active bindings in THIS workspace (RLS-scoped by the `scoped` middleware) —
    // a kind is "enabled" iff it has one. Carries the id so the console can disable.
    const bindings = await this.db.query<{ kind: string; id: string }>(
      `SELECT kind, id FROM workspace.connector_binding WHERE status = 'active'`,
    );
    const boundByKind = new Map(bindings.rows.map((b) => [b.kind, b.id]));
    const materialized = new Set(listWorldKinds(req.ctx.workspaceId));
    const connectors = providerCloudKinds().map((kind) => {
      const head = headByKind.get(kind);
      const mkt = mktByKind.get(kind);
      const bindingId = boundByKind.get(kind) ?? null;
      return {
        kind,
        displayName: head ?? mkt?.displayName ?? kind,
        // Prefer the marketplace descriptor's real category; fall back to 'Core'
        // for the bespoke head simulators (stripe/quickbooks/google/…).
        category: mkt?.category ?? 'Core',
        head: !!head,
        enabled: bindingId !== null,
        bindingId,
        materialized: materialized.has(kind),
      };
    }).sort((a, b) =>
      // Enabled first, then head connectors, then alphabetical — the operator's
      // most-relevant rows surface without scrolling 700 marketplace kinds.
      Number(b.enabled) - Number(a.enabled) || Number(b.head) - Number(a.head) || a.displayName.localeCompare(b.displayName),
    );
    res.status(200).json(ApiResponse.success({ enabled: true, total: connectors.length, connectors }));
  }

  /** GET /v1/workspaces/:id/connectors/mock/worlds
   *  MOCK-QA-CONSOLE — the operator's validation overview: the seeded
   *  ground-truth (the static Northwind universe — what "correct" looks like)
   *  plus which connector worlds the agent has actually exercised in THIS
   *  workspace. Read-only; gated 404 unless MOCK_PROVIDER_CLOUD. */
  async mockWorlds(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    res.status(200).json(ApiResponse.success({
      enabled: true,
      simulatedKinds: providerCloudKinds().sort(),
      materializedKinds: listWorldKinds(req.ctx.workspaceId).sort(),
      // The static seed every workspace shares — the AR ground-truth a chase
      // recipe is graded against (overdue invoices, the contacts, who is paid).
      groundTruth: { company: OUR_COMPANY, customers: CUSTOMERS, invoices: INVOICES, vendors: VENDORS, people: PEOPLE },
    }));
  }

  /** GET /v1/workspaces/:id/connectors/mock/:kind/world
   *  MOCK-QA-CONSOLE — the LIVE world for one connector: what the agent did
   *  (e.g. the Gmail drafts it created, the invoices it read/booked). Returns
   *  204 when the kind hasn't been exercised yet (distinct from an empty
   *  world). Read-only; gated. */
  async mockWorld(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) { res.status(400).json(ApiResponse.problemDetails('unknown-connector', 'Bad Request', 400, `unknown connector kind: ${req.params.kind}`, req.path)); return; }
    const world = readWorld(req.ctx.workspaceId, kindParse.data);
    if (world === undefined) {
      res.status(200).json(ApiResponse.success({ kind: kindParse.data, materialized: false, world: null }));
      return;
    }
    res.status(200).json(ApiResponse.success({ kind: kindParse.data, materialized: true, world }));
  }

  /** POST /v1/workspaces/:id/connectors/mock/webhook  { kind, bindingId, event }
   *  MOCK-CONNECT-PARITY P5b — deliver a SIGNED simulated provider webhook
   *  through the REAL inbound rails: ensure a signing secret (idempotent upsert
   *  via the real webhook-secret route, same vault path an operator uses), build
   *  the per-provider signed payload, loopback-POST it to the real receiver →
   *  signature verify → classify → events plane → AutomationRunner +
   *  WorkflowEventTrigger. `{trigger:'webhook'}` workflows actually FIRE in dev.
   *  Stripe is the reference builder; add builders as scenarios need them.
   *  Gated 404 unless MOCK_PROVIDER_CLOUD (invisible in production). */
  async mockWebhook(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx || !req.principal) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const parsed = z.object({
      kind: ConnectorKindSchema,
      bindingId: z.string().uuid(),
      event: z.record(z.string(), z.unknown()),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Validation Failed', 422, parsed.error.message, req.path)); return; }
    const { kind, bindingId } = parsed.data;
    const builder = MOCK_WEBHOOK_BUILDERS[kind];
    if (!builder) {
      res.status(400).json(ApiResponse.problemDetails('no-mock-webhook-builder', 'Bad Request', 400,
        `no signed mock webhook builder for ${kind}; available: ${Object.keys(MOCK_WEBHOOK_BUILDERS).join(', ')}`, req.path));
      return;
    }
    // Default an event id so the trigger's provider-event idempotency key is
    // always present (caller may override to test dedup).
    const event = { id: `evt_mock_${crypto.randomUUID()}`, ...parsed.data.event };
    const base = `${req.protocol}://${req.get('host')}`;
    // 1) Idempotent signing-secret upsert through the REAL route — identical
    //    validations + vault write as an operator registering one. Forwards the
    //    caller's own Authorization (humanOnly there holds for agents too).
    const secretRes = await fetch(
      `${base}/v1/workspaces/${req.ctx.workspaceId}/connectors/${kind}/${bindingId}/webhook-secret`,
      {
        method: 'POST',
        headers: { authorization: String(req.headers.authorization ?? ''), 'content-type': 'application/json' },
        body: JSON.stringify({ secret: MOCK_WEBHOOK_SIGNING_SECRET }),
      },
    );
    if (!secretRes.ok) {
      const detail = await secretRes.text().catch(() => '');
      res.status(502).json(ApiResponse.problemDetails('webhook-secret-upsert-failed', 'Bad Gateway', 502,
        `webhook-secret upsert returned ${secretRes.status}: ${detail.slice(0, 300)}`, req.path));
      return;
    }
    // 2) Signed delivery through the REAL inbound receiver (no auth — the
    //    signature header is the authority, exactly like a provider POST).
    const signed = builder(event);
    const hookRes = await fetch(`${base}/v1/webhooks/${req.ctx.workspaceId}/${kind}/${bindingId}`, {
      method: 'POST',
      headers: { [signed.headerName]: signed.headerValue, 'content-type': 'application/json' },
      body: signed.rawBody,
    });
    const receiver = await hookRes.json().catch(() => null);
    res.status(hookRes.ok ? 200 : 502).json(ApiResponse.success({
      delivered: hookRes.ok,
      receiverStatus: hookRes.status,
      eventId: event.id,
      receiver,
    }));
  }

  /** GET /v1/workspaces/:id/connectors/mock/document/:documentId
   *  Stream a pooled mock document's RAW bytes (correct Content-Type/Length/
   *  Disposition) so the UI/human downloads a real, real-sized file — this is
   *  where "real size" lives (no base64 inflation). Gated 404 unless
   *  MOCK_PROVIDER_CLOUD is set, so the surface is invisible in production. */
  async mockDocument(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) { res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path)); return; }
    if (!req.ctx) { res.status(401).json(ApiResponse.problemDetails('unauthorized', 'Unauthorized', 401, 'no workspace context', req.path)); return; }
    const documentId = String(req.params.documentId ?? '');
    try {
      const { buffer, mimeType, filename, sizeBytes } = getDocumentBytes(documentId);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Content-Length', String(sizeBytes));
      res.setHeader('Content-Disposition', `inline; filename="${filename.replace(/["\r\n]/g, '')}"`);
      res.status(200).end(buffer);
    } catch (err: unknown) {
      res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, err instanceof Error ? err.message : String(err), req.path));
    }
  }

  /** GET /v1/workspaces/:id/connectors/:kind/document/:ref
   *  PRODUCTION deliver-contract byte route. The `:ref` is the HMAC-SIGNED token a doc-bearing
   *  connector action minted (encodes bindingId + the SDK byte-fetch). decodeDocumentRef both
   *  (1) verifies the server signature — an agent cannot hand-craft a ref to an enumerated
   *  binding id — and (2) rejects any non-read SDK method, so this Gate-less re-dispatch can
   *  never trigger a money/destructive action. We then re-dispatch that byte-fetch through the
   *  normal scope-checked connector dispatch (credential-resolve) and STREAM the real bytes. The
   *  agent's download tool fetches this with its token, writes the bytes to the sandbox, and the
   *  agent READS them — the server never reads the content. (documentDelivery.ts.) */
  async connectorDocument(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const kind = String(req.params.kind ?? '');
    // decodeDocumentRef fails closed (null) on a bad signature, tamper, expiry, OR a non-read
    // method — collapsing all of those to the same opaque 400 (no oracle on which check failed).
    const ref = decodeDocumentRef(String(req.params.ref ?? ''));
    if (!ref || ref.kind !== kind) { res.status(400).json(ApiResponse.problemDetails('bad-document-ref', 'Bad Request', 400, 'invalid or mismatched document ref', req.path)); return; }
    const actingPrincipalId = await resolveActingPrincipal(req);
    const result = await dispatchConnectorAction(
      { db: this.db },
      {
        workspaceId: req.ctx.workspaceId,
        bindingId: ref.bindingId,
        actionName: ref.fetch.action,
        input: { method: ref.fetch.method, params: ref.fetch.params },
        principalId: req.principal.id,
        actingPrincipalId,
      },
    );
    if (!result.ok) {
      const status = DISPATCH_HTTP_STATUS[result.code] ?? 502;
      res.status(status).json(ApiResponse.problemDetails('document-fetch-failed', 'Bad Gateway', status, `could not fetch document bytes (${result.code})`, req.path));
      return;
    }
    const buf = bytesFromSdkResult((result.data as { data?: unknown })?.data ?? result.data);
    if (!buf) { res.status(502).json(ApiResponse.problemDetails('document-empty', 'Bad Gateway', 502, 'connector returned no document bytes', req.path)); return; }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(buf.length));
    res.status(200).end(buf);
  }

  // Node 18 has globalThis.crypto.randomUUID; the fallback covers ancient
  // runtimes (the workspaces-api image is Node 20 so this is defensive only).
  private async fallbackUuid(): Promise<string> {
    const { randomUUID } = await import('node:crypto');
    return randomUUID();
  }

  /** POST /v1/workspaces/:id/connectors/:kind/derive
   *  Generic one-shot setup flow. Takes `{ authMode, payload }`, looks up the
   *  registered CredentialDeriver for (kind, authMode), runs it, encrypts
   *  the derived payload to the vault, creates an active binding.
   *
   *  The payload the user submits typically contains short-lived secrets
   *  (admin keys, federation configs) — the deriver consumes them and
   *  returns the LONG-LIVED artifact (svc-acct keys, federation refs). Only
   *  the returned artifact is persisted; the input never touches the DB,
   *  the logs, or any other persistence layer.
   *
   *  Today's only deriver: OpenAI admin-key → per-workspace svc-acct
   *  (kind='openai', authMode='wif_admin_minted'). Future flows
   *  (Anthropic+wif, Google+vertex_wif) register their own derivers and
   *  ride the same endpoint — no controller code grows. */
  async deriveCredential(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) {
      res.status(400).json(ApiResponse.problemDetails('unknown-connector', 'Bad Request', 400, `unknown connector kind: ${req.params.kind}`, req.path)); return;
    }
    const kind: ConnectorKind = kindParse.data;
    const bodyParse = DeriveCredentialBodySchema.safeParse(req.body);
    if (!bodyParse.success) {
      res.status(422).json(ApiResponse.problemDetails('invalid-body', 'Validation Failed', 422, bodyParse.error.message, req.path)); return;
    }
    const { authMode, payload } = bodyParse.data;

    // Per D52 structural-ToS guardrail — same authModes-whitelist check the
    // paste flow uses. Banned modes (e.g., google+subscription) don't have
    // a deriver registered either, but checking authModes first gives a
    // clearer error.
    const connector = getConnector(kind);
    if (!connector) {
      res.status(400).json(ApiResponse.problemDetails('connector-not-registered', 'Bad Request', 400, `connector ${kind} has no registered handler`, req.path)); return;
    }
    if (!connector.authModes.includes(authMode)) {
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_DERIVE,
        { kind, authMode, reason: 'mode-not-allowed', d52: true }, 'denied');
      res.status(409).json(ApiResponse.problemDetails(
        'mode-not-allowed',
        'Conflict',
        409,
        `connector ${kind} does not support auth mode '${authMode}' (supported: ${connector.authModes.join(', ')})`,
        req.path,
      ));
      return;
    }

    const deriver = getDeriver(kind, authMode);
    if (!deriver) {
      // The connector's authModes whitelist includes this mode but no
      // deriver is registered yet (e.g., anthropic+wif before Phase 5b's
      // AnthropicWifDeriver lands). Surface 501 — the path is allowed but
      // not implemented.
      res.status(501).json(ApiResponse.problemDetails(
        'deriver-not-implemented',
        'Not Implemented',
        501,
        `no deriver registered for ${kind}+${authMode} yet`,
        req.path,
      ));
      return;
    }

    const principalId = req.principal.id;
    const result = await deriver.derive(payload, {
      workspaceId: req.ctx.workspaceId,
      principalId,
    });

    if (!result.ok) {
      const status =
        result.reason === 'invalid_credential' ? 412 :
        result.reason === 'invalid_input' ? 400 :
        result.reason === 'rate_limited' ? 429 :
        result.reason === 'provider_unreachable' ? 412 :
        result.reason === 'not_supported_yet' ? 501 :
        502; // unexpected_provider_status → bad gateway
      const title =
        status === 412 ? 'Precondition Failed' :
        status === 429 ? 'Too Many Requests' :
        status === 501 ? 'Not Implemented' :
        status === 502 ? 'Bad Gateway' :
        'Bad Request';
      // invalid_credential = denied (bad admin key — possibly stolen). Everything
      // else (provider 5xx, rate limit) = error (upstream issue, not a security event).
      const outcome: 'denied' | 'error' = result.reason === 'invalid_credential' ? 'denied' : 'error';
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_DERIVE,
        { kind, authMode, reason: result.reason }, outcome, principalId);
      res.status(status).json(ApiResponse.problemDetails(result.reason, title, status, result.providerError ?? `derive failed: ${result.reason}`, req.path)); return;
    }

    // Persist the derived payload — same path as the paste flow. The deriver
    // returned `{ apiKey, ... }` for the OpenAI admin-mint case; future
    // derivers may produce different shapes (e.g., `{ federationRuleRef }`)
    // — the vault is shape-agnostic, the binding's authMode determines how
    // WorkspaceVaultReader unwraps the payload at session-create time.
    const wireSecret = JSON.stringify(result.payload);
    const ciphertext = encryptSecret(wireSecret, req.ctx.workspaceId);

    const bindingId = (typeof crypto.randomUUID === 'function') ? crypto.randomUUID() : await this.fallbackUuid();
    const keyName = `connector:${kind}:${bindingId}`;

    await this.db.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, key_name)
         DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
      [req.ctx.workspaceId, keyName, ciphertext, principalId],
    );

    let row;
    try {
      row = await this.connectorRepo.insert({
        workspaceId: req.ctx.workspaceId,
        kind,
        authMode: authMode as AuthMethod,
        status: 'active',
        credentialsVaultRef: keyName,
        createdByPrincipalId: principalId,
        tierDetected: result.tierDetected,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/uniq_connector_binding_active/.test(msg)) {
        this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_DERIVE,
          { kind, authMode, reason: 'binding-already-active' }, 'denied', principalId);
        res.status(409).json(ApiResponse.problemDetails(
          'binding-already-active',
          'Conflict',
          409,
          `an active ${kind}/${authMode} binding already exists; revoke it first`,
          req.path,
        ));
        return;
      }
      throw err;
    }

    await this.linkVaultToBinding(req.ctx.workspaceId, keyName, row.id); // D-CPBH-8

    // Same ctx hygiene as CONNECTOR_CREATE — never include the deriver's
    // input payload (e.g., the user's admin key) or its returned secret.
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_DERIVE,
      ctx: { bindingId: row.id, kind, authMode, tierDetected: result.tierDetected ?? null },
    });
    res.status(201).json(ApiResponse.success({ binding: row }));
  }

  /** POST /v1/workspaces/:id/connectors/:kind/oauth/start
   *  Creates a `pending` binding row and 302s to the provider's authorize URL
   *  with a signed `state` carrying {workspaceId, principalId, kind, nonce, exp}. */
  async oauthStart(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) {
      res.status(400).json(ApiResponse.problemDetails('unknown-connector', 'Bad Request', 400, `unknown connector kind: ${req.params.kind}`, req.path)); return;
    }
    const kind: ConnectorKind = kindParse.data;
    const connector = getConnector(kind);
    if (!connector || !connector.oauth) {
      res.status(400).json(ApiResponse.problemDetails('oauth-unsupported', 'Bad Request', 400, `connector ${kind} does not support OAuth`, req.path)); return;
    }
    // MOCK-CONNECT-PARITY P2/D1 — in a mock-cloud env the flow ALWAYS terminates
    // in the simulator (even if real client env creds happen to be set: the
    // interceptor is fail-closed, so a real authorize redirect would dead-end at
    // a blocked token exchange — and a real token would be ~ws~-unmarked anyway).
    const mockConnect = isMockOAuthConnectable(kind);
    if (!mockConnect && !isOAuthConfigured(connector)) {
      res.status(503).json(ApiResponse.problemDetails(
        'oauth-not-configured',
        'Service Unavailable',
        503,
        `${connector.displayName} OAuth is not configured (set ${connector.oauth.clientIdEnv} + ${connector.oauth.clientSecretEnv})`,
        req.path,
      ));
      return;
    }

    // ── Subdomain-templated providers (Zendesk) ─────────────────────────────
    // Some providers host OAuth under a customer-owned subdomain
    // (https://<sub>.zendesk.com/oauth/...). The registry stores the literal
    // `{subdomain}` placeholder; the start route requires the caller to pass
    // `subdomain` in the request body, validates it, substitutes both
    // authorize + token URLs, and encodes it into the state token so the
    // callback can substitute the token URL the same way.
    const needsSubdomain = connector.oauth.authorizeUrl.includes('{subdomain}') || connector.oauth.tokenUrl.includes('{subdomain}');
    const rawSubdomain = typeof req.body?.subdomain === 'string' ? req.body.subdomain.trim().toLowerCase() : '';
    if (needsSubdomain) {
      if (!rawSubdomain) {
        res.status(400).json(ApiResponse.problemDetails('subdomain-required', 'Bad Request', 400,
          `${connector.displayName} requires a \`subdomain\` field in the request body (your-org subdomain — e.g. \`acme\` for acme.zendesk.com)`, req.path));
        return;
      }
      if (!SUBDOMAIN_REGEX.test(rawSubdomain)) {
        res.status(400).json(ApiResponse.problemDetails('subdomain-invalid', 'Bad Request', 400,
          'subdomain must be a valid RFC-1123 hostname segment (alphanumeric + hyphen, no leading/trailing hyphen)', req.path));
        return;
      }
    }

    // Create the pending binding BEFORE redirecting — the callback uses the row
    // id to flip status='active'. If the user abandons the flow, the pending row
    // ages out (a periodic cleanup job is future Phase 2 work).
    //
    // The OAuth start path always creates an 'oauth' mode binding; LLM kinds
    // that support other modes (api_key, subscription, wif*) go through
    // separate paste / device-flow / federation endpoints (WS-CONNECTORS-LLM).
    const principalId = req.principal.id;

    // ── CONNECTOR-PRINCIPAL-BINDING §6.2 — resolve the binding scope ─────────
    // Enforcement (the ConnectionResolver PEP + the runtime-api-signed X-Waker-Assertion) is
    // ALWAYS on and fail-closed, so honouring a 'principal' install is safe: a personal binding is
    // only ever usable by its owner, and is unreachable (NULL) without a trusted waker — there is no
    // unenforced-personal-row window, which is why the old CPB_PERSONAL_BINDINGS gate is gone.
    // (Dropping it also removes a silent consent-downgrade: while the flag was off, a member picking
    // "Personal" had it discarded and got a workspace-shared binding — the opposite of their choice.)
    // workspace_only kinds force 'workspace' (400 if 'principal' requested); 'either' kinds
    // (slack/github/google_workspace-oauth) honour the optional body.bindingScope, else the per-kind
    // default. A user-token kind installed at WORKSPACE scope demands explicit share-personal-account
    // consent (the GitHub/Slack "shared user token" footgun → an informed, audited choice).
    const requestedScope: BindingScope | undefined =
      req.body?.bindingScope === 'workspace' || req.body?.bindingScope === 'principal'
        ? req.body.bindingScope
        : undefined;
    const scopeR = resolveInstallScope(kind, 'oauth', requestedScope);
    if (!scopeR.ok) {
      res.status(400).json(ApiResponse.problemDetails('invalid-binding-scope', 'Bad Request', 400,
        `${connector.displayName} cannot be connected with binding scope 'principal' — it is a shared, workspace-level connection.`, req.path));
      return;
    }
    if (scopeR.requiresShareConsent && req.body?.acknowledgedSharePersonalAccount !== true) {
      res.status(412).json(ApiResponse.problemDetails('share-personal-account-consent-required', 'Precondition Required', 412,
        `${connector.displayName} uses YOUR personal account token — connecting it at workspace scope exposes your private data (e.g. repos/DMs) to every workspace member and automated agent. Re-send with acknowledgedSharePersonalAccount=true to confirm, or choose 'personal' scope.`, req.path));
      return;
    }
    const scope = scopeR.scope as BindingScope;
    const boundPrincipalId: string | null = scope === 'principal' ? principalId : null;

    // ── CONTEXT-GENESIS §7.1 staged scope ───────────────────────────────────
    // An optional `scopeStage` requests EXACTLY that stage's scopes (e.g. Gmail
    // `metadata` then `readonly`) instead of the full connector grant — progressive,
    // least-privilege consent. Absent → the legacy full-grant flow (unchanged). The
    // exact scopes are sealed in the state + recorded on the binding so a later sweep
    // clamps its reads against precisely what the user granted.
    const stages = connector.oauth.scopeStages;
    const rawStage = typeof req.body?.scopeStage === 'string' ? req.body.scopeStage.trim() : '';
    let requestedScopes: readonly string[] = connector.oauth.scopes;
    if (rawStage) {
      if (!stages || !isStageKnown(stages, rawStage)) {
        res.status(400).json(ApiResponse.problemDetails('unknown-scope-stage', 'Bad Request', 400,
          `${connector.displayName} has no OAuth scope stage "${rawStage}"${stages ? ` (known: ${Object.keys(stages).join(', ')})` : ''}`, req.path));
        return;
      }
      requestedScopes = scopesForStage(stages, rawStage);
    }

    const binding = await this.connectorRepo.insert({
      workspaceId: req.ctx.workspaceId,
      kind,
      authMode: 'oauth',
      status: 'pending',
      credentialsVaultRef: null,
      createdByPrincipalId: principalId,
      boundPrincipalId,
      installedFor: { principal: { id: principalId }, scope, capturedAt: new Date().toISOString(), ...(rawStage ? { scopeStage: rawStage, requestedScopes } : {}) },
    });

    const state = mintOAuthState({
      workspaceId: req.ctx.workspaceId,
      principalId,
      kind,
      bindingScope: scope,
      ...(needsSubdomain ? { subdomain: rawSubdomain } : {}),
      ...(rawStage ? { requestedScopes } : {}),
    });

    const redirectUri = this.callbackUrl(req, kind);
    // Substitute {subdomain} BEFORE URL parsing so the host is correct (a raw
    // `https://{subdomain}.zendesk.com/...` URL-encodes the braces and DNS-fails).
    const authorizeUrlStr = needsSubdomain
      ? connector.oauth.authorizeUrl.replace('{subdomain}', rawSubdomain)
      : connector.oauth.authorizeUrl;
    // MOCK-CONNECT-PARITY P2 — the mock branch swaps ONLY the authorize
    // destination: same pending row, same signed state, same callback. The
    // simulated consent page (oauthMockAuthorize) 302s straight back with a
    // ~ws~-marked code; no real-provider params (client_id et al.) apply.
    const url = mockConnect
      ? new URL(redirectUri.replace(/\/callback$/, '/mock-authorize'))
      : new URL(authorizeUrlStr);
    if (!mockConnect) {
      url.searchParams.set('client_id', dynamicEnv(connector.oauth.clientIdEnv) as string);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', requestedScopes.join(' '));
    }
    url.searchParams.set('state', state);
    // Offline access (Google et al.): without these, providers that mint
    // short-lived access tokens never return a refresh token, so the binding
    // dies ~1h after connect. `prompt=consent` forces re-issue on reconnect.
    if (!mockConnect && connector.oauth.offline) {
      url.searchParams.set('access_type', 'offline');
      url.searchParams.set('prompt', 'consent');
    }

    // CONNECTOR_OAUTH_START success — captures who initiated the OAuth flow even
    // if the user abandons before the callback. ctx carries bindingId so an
    // operator can correlate an orphaned pending row with the initiating action.
    // No secrets here — the state token is signed but not sensitive at rest.
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_OAUTH_START,
      ctx: { bindingId: binding.id, kind, ...(needsSubdomain ? { subdomain: rawSubdomain } : {}) },
    });
    // Surface the binding id + redirect URL — clients may either follow the
    // 302 OR consume the JSON for SPA-driven popup OAuth.
    if (req.accepts('json') && !req.accepts('html')) {
      res.json(ApiResponse.success({ bindingId: binding.id, redirectUrl: url.toString() }));
      return;
    }
    res.redirect(302, url.toString());
  }

  /** GET /v1/connectors/:kind/oauth/mock-authorize?state=
   *  MOCK-CONNECT-PARITY P2 — the simulated provider consent page. Public like
   *  the real callback (the popup arrives with no Authorization header; the
   *  signed state is the sole authority) and 404-gated on MOCK_PROVIDER_CLOUD,
   *  exactly like mockBind. Verifies OUR state HMAC, mints a ~ws~-marked code,
   *  and 302s to the server-recomputed canonical callback (D2 — any
   *  redirect_uri param is ignored: zero open-redirect surface). Everything
   *  downstream is the REAL rails: exchangeCode (intercepted by the oauth.ts
   *  token stub), vault, rotation, activate, connector.activated. */
  async oauthMockAuthorize(req: AuthedReq, res: Response): Promise<void> {
    if (!liveEnv.mockProviderCloud()) {
      res.status(404).json(ApiResponse.problemDetails('not-found', 'Not Found', 404, 'provider-cloud mock is not enabled', req.path));
      return;
    }
    const rawKind = String(req.params.kind ?? 'unknown');
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) {
      return callbackError(res, 400, rawKind, `Unknown connector kind: ${rawKind}.`);
    }
    const kind: ConnectorKind = kindParse.data;
    if (!isMockOAuthConnectable(kind)) {
      return callbackError(res, 400, kind, `Connector ${kind} has no simulated OAuth token endpoint.`);
    }
    const state = String(req.query.state ?? '');
    const verified = state ? verifyOAuthState(state) : null;
    if (!verified || verified.kind !== kind) {
      return callbackError(res, 400, kind, 'The authorization state token is invalid or has expired — please start the connection again.');
    }
    const code = `mock~ws~${verified.workspaceId}~${kind}`;
    // Intuit appends the company realm as a CALLBACK QUERY PARAM — emit it for
    // quickbooks (the fixed realm mockCredentialFor pins) so the mock flow
    // exercises the SAME realmId-capture path a real QBO connect uses (§7.1).
    const extra = kind === 'quickbooks' ? '&realmId=mock-realm-9130' : '';
    res.redirect(302, `${this.callbackUrl(req, kind)}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}${extra}`);
  }

  /** GET /v1/connectors/:kind/oauth/callback?code=&state=
   *  The single, workspace-AGNOSTIC OAuth callback — one redirect URI per
   *  connector kind covers every tenant. The signed `state` token is the SOLE
   *  authority for which workspace + principal this grant belongs to (there is
   *  no :workspaceId in the path). We verify state → bind that workspace's RLS
   *  context → exchange code → encrypt token to vault → flip binding to active. */
  async oauthCallback(req: AuthedReq, res: Response): Promise<void> {
    const rawKind = String(req.params.kind ?? 'unknown');
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) {
      return callbackError(res, 400, rawKind, `Unknown connector kind: ${rawKind}.`);
    }
    const kind: ConnectorKind = kindParse.data;
    const code = String(req.query.code ?? '');
    const state = String(req.query.state ?? '');
    if (!code || !state) {
      return callbackError(res, 400, kind, 'Authorization callback is missing the code or state parameter.');
    }

    const verified = verifyOAuthState(state);
    if (!verified) {
      // CSRF / replay / forged-state attempt. The HMAC failure is itself the
      // rejection; with no verified workspace there is nothing to attribute.
      return callbackError(res, 400, kind, 'The authorization state token is invalid or has expired — please start the connection again.');
    }
    // The state's `kind` MUST match the URL `:kind` — a mismatch means a state
    // token minted for one connector was replayed against another's callback.
    if (verified.kind !== kind) {
      return callbackError(res, 400, kind, 'The authorization state belongs to a different connector.');
    }
    const workspaceId = verified.workspaceId;
    // Bind req.ctx so auditEvent + audit.emit attribute to the resolved
    // workspace (the public callback route has no workspaceContext middleware —
    // the state IS the workspace authority).
    (req as AuthedReq).ctx = { workspaceId };

    // getConnector returns undefined for LLM kinds (anthropic/openai/google)
    // which live under modules/connectors/llm/. Fail closed if hit.
    const connector = getConnector(kind);
    if (!connector || !connector.oauth) {
      return callbackError(res, 400, kind, `Connector ${kind} does not support OAuth.`);
    }
    const oauth = connector.oauth; // non-null after the guard (closure-stable)

    // Everything below touches workspace-scoped tables (vault_secrets,
    // connector_binding). The public callback route can't bind RLS from the URL
    // (no :workspaceId), so we bind the state-resolved workspace here. RLS reset
    // + connection release are handled by runInWorkspace's finally.
    await this.db.runInWorkspace({ workspaceId, principalId: verified.principalId }, async () => {
      // Look up the pending binding the state was bound to. The unique partial
      // index on `active` lets us trust there's at most one pending row per kind.
      const bindings = await this.connectorRepo.listForWorkspace();
      // Match the pending row to the STATE's scope (CONNECTOR-PRINCIPAL-BINDING):
      // concurrent workspace + personal installs of the same kind can both be
      // pending, so the scope intent carried in the signed state disambiguates.
      const wantBound = verified.bindingScope === 'principal' ? verified.principalId : null;
      const pending = bindings.find(
        (b) => b.kind === kind && b.status === 'pending' && (b.boundPrincipalId ?? null) === wantBound,
      );
      if (!pending) {
        // Verifiable state but no pending row — a replay (binding already
        // activated or revoked). A valid state must not work twice.
        this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
          { kind, reason: 'binding-not-pending' }, 'denied', verified.principalId);
        return callbackError(res, 404, kind, 'No pending connection to finish — it may have already been completed or revoked.');
      }

      // For subdomain-templated providers (Zendesk), substitute the customer's
      // subdomain (carried in the state token) into the token URL.
      const tokenUrl = oauth.tokenUrl.includes('{subdomain}') && verified.subdomain
        ? oauth.tokenUrl.replace('{subdomain}', verified.subdomain)
        : oauth.tokenUrl;

      let tokenJson: { access_token?: string; refresh_token?: string; expires_in?: number; [k: string]: unknown };
      try {
        tokenJson = await this.exchangeCode({
          tokenUrl,
          code,
          clientId: dynamicEnv(oauth.clientIdEnv) as string,
          clientSecret: dynamicEnv(oauth.clientSecretEnv) as string,
          redirectUri: this.callbackUrl(req, kind),
        });
      } catch (err: any) {
        // Provider-side token exchange failure — `error`, not `denied`: the
        // user's intent was legitimate but upstream rejected. providerError is
        // the upstream's message, NEVER the code/client_secret.
        this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
          { kind, reason: 'oauth-exchange-failed', providerError: err?.message ?? '' },
          'error', verified.principalId);
        return callbackError(res, 502, kind, `Token exchange with ${kind} failed: ${err?.message ?? 'unknown provider error'}.`);
      }
      if (!tokenJson.access_token) {
        this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
          { kind, reason: 'oauth-no-token' }, 'error', verified.principalId);
        return callbackError(res, 502, kind, `${kind} returned a response without an access token.`);
      }

      // Stamp absolute expiry (ms-epoch) from the provider's expires_in so
      // oauthRefresh.ensureFreshOAuthCredential can renew before the boundary.
      // Absent for providers that mint long-lived tokens.
      let credentialBlob: Record<string, unknown> = {
        ...tokenJson,
        ...(typeof tokenJson.expires_in === 'number'
          ? { expiry_date: Date.now() + tokenJson.expires_in * 1000 }
          : {}),
      };
      // QuickBooks (Intuit) — the company realm arrives as a CALLBACK QUERY
      // PARAM (`realmId`), never in the token response, and the adapter cannot
      // call /v3/company/<realmId>/* without it (MOCK-CONNECT-PARITY §7.1 —
      // pre-fix, every real QBO connect landed a broken credential). Query
      // param wins over any token-body value (the authoritative Intuit source).
      if (kind === 'quickbooks' && typeof req.query.realmId === 'string' && req.query.realmId) {
        credentialBlob.realm_id = req.query.realmId;
      }
      // Per-kind post-OAuth augmentation. WhatsApp's Embedded Signup returns
      // only the bare token; the actions handler also needs phone_number_id.
      if (kind === 'whatsapp') {
        try {
          const augmented = await fetchWhatsappPhoneNumber(String(tokenJson.access_token));
          if (!augmented.phoneNumberId) {
            this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
              { kind, reason: 'whatsapp-no-phone-number' }, 'error', verified.principalId);
            return callbackError(res, 502, kind,
              'The OAuth grant succeeded but no phone number is linked to your WhatsApp Business Account. Add a phone number in the Meta Business Manager and reconnect, or use the API-key path.');
          }
          credentialBlob = {
            ...credentialBlob,
            phone_number_id: augmented.phoneNumberId,
            waba_id: augmented.wabaId,
            display_phone_number: augmented.displayPhoneNumber,
            verified_name: augmented.verifiedName,
          };
        } catch (err) {
          this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
            { kind, reason: 'whatsapp-augment-failed', providerError: (err as Error).message ?? '' },
            'error', verified.principalId);
          return callbackError(res, 502, kind,
            `Failed to enumerate your WhatsApp Business Account: ${(err as Error).message}. The OAuth grant was discarded; please try again or use the API-key path.`);
        }
      }

      // Encrypt the full token JSON to the vault. AAD = workspaceId so a copied
      // row can't be decrypted under another tenant.
      // BROWSER-CONTROL PR6 / CPB F2a — personal (principal-scoped) OAuth credential:
      // bind the ciphertext to (ws, binding, principal). Workspace-scoped → legacy ws AAD.
      const ciphertext = encryptSecret(
        JSON.stringify(credentialBlob),
        connectorVaultAad({ workspaceId, bindingId: pending.id, boundPrincipalId: pending.boundPrincipalId }),
      );
      const keyName = `connector:${kind}:${pending.id}`;
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-8 — the pending binding row ALREADY
      // exists here (created at oauthStart), so we can set vault_secrets.binding_id INLINE (the
      // strongest of the 4 sites — no follow-up UPDATE). Makes migration-166's ON DELETE CASCADE
      // real so principal-erase / member-leave destroys this OAuth token atomically.
      await this.db.query(
        `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id, binding_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (workspace_id, key_name)
           DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now(), binding_id = EXCLUDED.binding_id`,
        [workspaceId, keyName, ciphertext, verified.principalId, pending.id],
      );

      // For Google Workspace, label the connected account (Workspace org vs
      // personal Gmail) from the id_token so the operator sees it at a glance.
      const tierDetected = kind === 'google_workspace'
        ? this.describeGoogleAccount(tokenJson.id_token)
        : undefined;

      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D5/D6 — capture WHICH provider account consented.
      // The identifier (Google email today; other kinds need a per-provider /userinfo fetch — see
      // extractProviderAccount) drives: (a) the multi-account `label` so a principal's 2nd account of
      // a kind coexists instead of colliding on the unique index; (b) the enriched installed_for that
      // powers /me rendering, drift detection (a re-OAuth from a DIFFERENT account = new consent), and
      // the consent receipt. label is personal-only — a workspace binding has no per-account discriminator.
      const providerAccount = this.extractProviderAccount(kind, tokenJson);
      const isPersonal = !!pending.boundPrincipalId;
      const label = isPersonal && providerAccount?.identifier ? providerAccount.identifier : null;
      const installedFor: Record<string, unknown> = {
        principal: { id: verified.principalId },
        scope: isPersonal ? 'principal' : 'workspace',
        workspace: { id: workspaceId },
        consentCopyVersion: CONSENT_COPY_VERSION,
        capturedAt: new Date().toISOString(),
        ...(providerAccount ? { providerAccount: { ...providerAccount, capturedAt: new Date().toISOString() } } : {}),
        // CONTEXT-GENESIS §7.1 — record EXACTLY which scopes were granted this round (staged
        // flows only). The Genesis sweep clamps its reads against this: no body-read until the
        // binding records gmail.readonly. A non-staged full grant omits it (the sweep treats an
        // un-recorded google_workspace binding as the full read/write grant — gmail.modify ⊇ read).
        ...(verified.requestedScopes ? { grantedScopes: verified.requestedScopes } : {}),
      };

      // Re-OAuth = rotate credential. The unique partial index
      // `uniq_connector_binding_active (workspace_id, kind, auth_mode, bound_principal_id, label)
      //  WHERE status = 'active'` reserves the slot, so if the user already has an active binding of
      // the same kind+auth_mode+scope+ACCOUNT (a previously successful connect, or a stale row), the
      // activate UPDATE below would 23505. Revoke the prior active row first — the user just re-authed
      // that ACCOUNT, so their intent is "use the new grant." Scope+account-aware (D5): rotation
      // releases ONLY the same (scope, label) slot — re-OAuthing a personal binding must not revoke
      // the workspace one, and connecting a SECOND account (different label) must not revoke the first.
      // The pending vault write above is idempotent (ON CONFLICT key_name), so we don't leak a secret.
      await this.connectorRepo.revokePriorActive(kind, pending.authMode, pending.boundPrincipalId, label);

      // D5 first-wins default (computed AFTER rotation): if the principal has no DEFAULT active
      // binding of this kind — the first account, OR a re-OAuth that just revoked the prior default —
      // this binding becomes the default resolveByKind prefers. Otherwise it joins as a non-default
      // account the operator can promote via PATCH /me/connections/:id/default.
      const isDefaultForPrincipal = isPersonal
        ? !(await this.connectorRepo.hasDefaultPersonalBindingOfKind(kind, pending.boundPrincipalId!))
        : false;

      const activated = await this.connectorRepo.activate(pending.id, keyName, {
        tierDetected,
        label,
        isDefaultForPrincipal,
        installedFor,
      });
      if (!activated) {
        return callbackError(res, 409, kind, 'The connection was no longer in a pending state — it may have already been completed.');
      }
      // WhatsApp Model A — index the augmented phone_number_id so app-level
      // inbound routes to this tenant. Runs inside runInWorkspace; req.ctx was
      // bound from the state-resolved workspace above.
      if (kind === 'whatsapp') {
        await this.persistWhatsappRouting(req, activated.id,
          typeof credentialBlob.phone_number_id === 'string' ? credentialBlob.phone_number_id : null,
          {
            displayPhoneNumber: typeof credentialBlob.display_phone_number === 'string' ? credentialBlob.display_phone_number : null,
            wabaId: typeof credentialBlob.waba_id === 'string' ? credentialBlob.waba_id : null,
          });
      }
      void this.audit?.emit({
        workspaceId,
        principalId: verified.principalId,
        primitive: AUDIT_PRIMITIVES.CONNECTOR_OAUTH_CALLBACK,
        ctx: { bindingId: activated.id, kind, authMode: activated.authMode },
      });
      // Fire connector.activated — mirrors the api_key path (createConnection) and
      // mockBind. OAuth is the ONLY way the `either`-scope kinds (google_workspace /
      // slack / github) can connect, so WITHOUT this a live agent never learns the
      // binding went active: its connector catalog cache (mcp-agent-server
      // loadConnectorCatalog) stays on the boot snapshot, `connector_list` keeps
      // reporting the kind unbound, the connector_suggest continuation never resumes,
      // and agents-api's StuckAgentReviver never retries. A full catalog reload also
      // self-heals the re-OAuth rotation above (revokePriorActive) by re-fetching the
      // fresh binding set. Fire-and-forget; publish failures log only.
      void this.activationPublisher?.publish({
        workspaceId,
        bindingId: activated.id,
        kind,
        authMode: activated.authMode,
        tierDetected,
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(callbackPage({
        kind,
        status: 'connected',
        title: 'Connected',
        detail: `${kind} is now connected to your workspace.`,
      }));
    });
  }

  async revokeBinding(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const bindingId = req.params.bindingId;
    if (!bindingId) { res.status(400).json(ApiResponse.problemDetails('binding-required', 'Bad Request', 400, 'binding id required', req.path)); return; }
    // Resolve up-front so we have it for both the success and not-found audit
    // rows — and so a not-found attempt records who tried.
    const principalId = req.principal.id;
    const row = await this.connectorRepo.revoke(bindingId);
    if (!row) {
      // Revoke attempts against a missing/already-revoked binding are
      // operationally interesting (typo, race) but also potentially probing —
      // audit as `error` so a security review can spot patterns. ctx carries
      // the requested bindingId (untrusted input) — caller already validated
      // it's a non-empty string.
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_REVOKE,
        { bindingId, reason: 'binding-not-found' }, 'error', principalId);
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'binding not found or already revoked', req.path)); return;
    }
    // WhatsApp Model A — drop the routing index so inbound for this number
    // stops resolving to a now-revoked binding. (Hard delete cascades via FK;
    // this covers the soft revoke that leaves the binding row for audit.)
    if (row.kind === 'whatsapp') {
      await this.connectorRepo.deleteWhatsappRoutingForBinding(row.id).catch(() => {});
    }
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_REVOKE,
      ctx: { bindingId: row.id, kind: row.kind, authMode: row.authMode },
    });
    // Fire-and-forget: tell the mcp-agent-server to drop this binding's
    // <kind>.<action> tools from active sessions. Mirrors activationPublisher
    // on the create path. Best-effort; a NATS hiccup never blocks the 200.
    void this.revocationPublisher?.publish({
      workspaceId: req.ctx.workspaceId,
      bindingId: row.id,
      kind: row.kind,
    });
    res.json(ApiResponse.success({ binding: row }));
  }

  // AGENT-CAPABILITY-GAP-AUDIT Phase 2 — agent-callable, GATED binding revoke.
  // The human DELETE route (revokeBinding) stays humanOnly + direct. This member-floor POST lets
  // an AGENT request a revoke: the gate holds it as a connector.revoke approval (access-class ⇒ a
  // human approves; ActionApprovalService's executor carries it out). A human reaching this path is
  // self-authorizing → revoked immediately (DELETE parity).
  async requestRevokeBinding(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const bindingId = req.params.bindingId;
    if (!bindingId) { res.status(400).json(ApiResponse.problemDetails('binding-required', 'Bad Request', 400, 'binding id required', req.path)); return; }
    const principalId = req.principal.id;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 280) : undefined;

    // Confirm the binding exists (RLS-scoped) before gating, so an agent can't raise an approval
    // against a phantom / cross-tenant binding id.
    const existing = await this.connectorRepo.findById(bindingId);
    if (!existing) {
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'binding not found or already revoked', req.path)); return;
    }

    const riskCategory = riskCategoryForActionKind('connector.revoke')!; // 'access'
    const action: TypedAction = { kind: 'connector.revoke', bindingId, connectorKind: existing.kind, summary: `Revoke the ${existing.kind} connector` };
    const decision = evaluateGate({ principal: { type: req.principal.type, id: principalId }, action, riskCategory, ctx: { workspaceId: req.ctx.workspaceId } });

    if (decision.effect === 'deny') {
      res.status(403).json(ApiResponse.problemDetails('gate-denied', 'Forbidden', 403, decision.reason, req.path)); return;
    }
    if (decision.effect === 'hold' || decision.effect === 'review') {
      const repo = new ActionApprovalRepository(this.db);
      const record = await repo.create({
        workspaceId: req.ctx.workspaceId,
        requesterId: principalId,
        action,
        riskCategory,
        gateLevel: 'approval',
        evidence: { summary: `Revoke the ${existing.kind} connector${reason ? ` — ${reason}` : ''}` },
        channelId: typeof req.body?.channelId === 'string' ? req.body.channelId : undefined,
        expiresAt: approvalExpiry(),
      });
      if (record.status === 'pending') void this.approvalNotifier?.notifyRequested(record);
      res.status(202).json(ApiResponse.success({ status: 'held', approvalId: record.id, riskCategory })); return;
    }

    // effect === 'allow' (human self-authorizing) → revoke now, mirroring revokeBinding.
    const row = await this.connectorRepo.revoke(bindingId);
    if (!row) {
      this.auditEvent(req, AUDIT_PRIMITIVES.CONNECTOR_REVOKE, { bindingId, reason: 'binding-not-found' }, 'error', principalId);
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'binding not found or already revoked', req.path)); return;
    }
    if (row.kind === 'whatsapp') await this.connectorRepo.deleteWhatsappRoutingForBinding(row.id).catch(() => {});
    void this.audit?.emit({ workspaceId: req.ctx.workspaceId, principalId, primitive: AUDIT_PRIMITIVES.CONNECTOR_REVOKE, ctx: { bindingId: row.id, kind: row.kind, authMode: row.authMode } });
    void this.revocationPublisher?.publish({ workspaceId: req.ctx.workspaceId, bindingId: row.id, kind: row.kind });
    res.json(ApiResponse.success({ status: 'revoked', binding: row }));
  }

  // ── Automations ────────────────────────────────────────────────────────────
  async createAutomation(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const principalId = req.principal.id;
    const parsed = AutomationRuleInsertSchema.safeParse({
      ...req.body,
      workspaceId: req.ctx.workspaceId,
      createdByPrincipalId: principalId,
    });
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-automation', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const row = await this.automationRepo.insert(parsed.data);
    res.status(201).json(ApiResponse.success({ automation: row }));
  }

  async listAutomations(req: AuthedReq, res: Response): Promise<void> {
    // Agent-callable read (Class A). Mutating routes (createAutomation) mount
    // requireHuman() at the boundary — rule creation is a human contract.
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }
    const rows = await this.automationRepo.listForWorkspace();
    res.json(ApiResponse.success({ automations: rows }));
  }

  // ── Actions (WS-CONNECTORS-MARKETPLACE §3 + P7) ───────────────────────────
  /** POST /v1/connections/:bindingId/actions/:actionName
   *
   *  Server-side dispatch for an agent-callable connector action. The
   *  mcp-agent-server's connectors-registry hot-load registers MCP tools
   *  named `<kind>.<action>` that call this route — the connector's handler
   *  runs IN-SERVICE here, so the provider credential never crosses the
   *  agent boundary. Per D64 widget click events flow the same path —
   *  agents observe the resulting widget but never the click event itself.
   *
   *  Pipeline:
   *    1) Authn/authz (member of workspace, via existing route middleware).
   *    2) Load the binding by id. 404 if missing; 410 if status != 'active'
   *       (revoked / broken / pending bindings can't be invoked).
   *    3) Look up the connector + action by name. 404 on either miss.
   *    4) Validate input against action.inputSchema. 400 on parse failure.
   *    5) Decrypt the vault credential (AAD = workspaceId).
   *    6) Invoke handler. On throw → 502 'external-error' with provider's
   *       message redacted of any credential bytes that snuck into it.
   *    7) Return { data, widget? } envelope.
   *
   *  Refusal modes intentionally narrow — connectors don't need to know
   *  about auth/RLS/vault; they only see the typed input + decrypted
   *  credential.
   */
  async dispatchAction(req: AuthedReq, res: Response): Promise<void> {
    // Dynamic connector tools (github.*, slack.*, ...) land here. The squad MCP's
    // hot-load registers each `<kind>.<action>` tool with a handler that proxies
    // to this endpoint with the agent's JWT — Class A, agent-callable.
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }

    const bindingId = String(req.params.bindingId || '');
    const actionName = String(req.params.actionName || '');
    if (!bindingId) { res.status(400).json(ApiResponse.problemDetails('binding-required', 'Bad Request', 400, 'binding id required', req.path)); return; }
    if (!actionName) { res.status(400).json(ApiResponse.problemDetails('action-required', 'Bad Request', 400, 'action name required', req.path)); return; }

    // CONNECTOR-PRINCIPAL-BINDING §7.3 / D-CPB-18 — the SECURITY-CRITICAL cut.
    // `actingPrincipalId` (the human on whose behalf a personal binding may be used)
    // is derived ONLY from a server-trusted source, NEVER from agent-supplied input.
    const actingPrincipalId = await resolveActingPrincipal(req);
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — resolve the binding's
    // bound principal so the decision-ledger audit row records `bound_principal_id` on the by-ID
    // path too (parity with by-kind). One indexed SELECT on this admin/explicit path; `undefined`
    // (binding not found) ⇒ dispatch 404s downstream anyway. Pass `null` not `undefined` so a found
    // workspace binding logs bound=null (shared), not "field omitted".
    const byIdBinding = await this.connectorRepo.findById(bindingId);
    return this.runResolvedDispatch(req, res, bindingId, actionName, actingPrincipalId, byIdBinding?.boundPrincipalId ?? null);
  }

  /**
   * By-KIND dispatch (CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §1 / D-CPBH-1).
   *
   * The MCP tool surface is now ONE `<kind>_action` per DISTINCT kind, not per
   * binding — because WHICH binding a call uses (a member's personal Gmail vs the
   * workspace Gmail of the same kind) is chosen here, at call time, from the
   * server-trusted acting principal. We resolve kind → binding through the single
   * ConnectionResolver PEP, then run the SAME dispatch as the by-id route. The by-id
   * route (`dispatchAction`) stays for the explicit-bindingId path (admin/test).
   */
  async dispatchActionByKind(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }

    // An unknown/garbage kind has no binding — return the SAME 404 as the no-binding
    // case (don't reveal which kinds are valid here; the catalog is for discovery).
    const kindParse = ConnectorKindSchema.safeParse(req.params.kind);
    if (!kindParse.success) return noBinding(res);
    const kind = kindParse.data;
    const actionName = String(req.params.actionName || '');
    if (!actionName) { res.status(400).json(ApiResponse.problemDetails('action-required', 'Bad Request', 400, 'action name required', req.path)); return; }

    const actingPrincipalId = await resolveActingPrincipal(req);

    // The single scope PEP selects with precedence (my-personal > workspace-shared >
    // deny) against the trusted acting principal. A NULL acting principal (autonomous,
    // or no trusted waker) can only ever resolve a workspace-shared binding — personal
    // bindings are unreachable (fail-closed). RLS is bound by the `scoped` middleware.
    const outcome = await new ConnectionResolver(this.db).resolveByKind(req.ctx.workspaceId, kind, actingPrincipalId);
    if (!outcome.ok) {
      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-14 — record the DENIED resolution in the
      // decision ledger. The agent-facing response is collapsed for anti-enumeration (mapResolveError),
      // but the audit row carries the real verdict (resolve_code) + the acting principal for alerting.
      void this.audit?.emit({
        workspaceId: req.ctx.workspaceId,
        principalId: req.principal.id,
        primitive: AUDIT_PRIMITIVES.CONNECTOR_ACTION,
        ctx: { connectionId: null, action: actionName, kind, acting_principal_id: actingPrincipalId, resolve_code: outcome.code },
        outcome: 'denied',
      });
      return mapResolveError(res, outcome, req.principal.type);
    }

    return this.runResolvedDispatch(req, res, outcome.binding.id, actionName, actingPrincipalId, outcome.binding.bound_principal_id);
  }

  /**
   * Shared dispatch tail for the by-id (`dispatchAction`) + by-kind
   * (`dispatchActionByKind`) routes. `bindingId` is already resolved (from the URL,
   * or via ConnectionResolver.resolveByKind). Evaluates the Action Gate, dispatches
   * the connector action, emits the CONNECTOR_ACTION audit row, and maps the
   * dispatcher result → HTTP.
   */
  private async runResolvedDispatch(
    req: AuthedReq,
    res: Response,
    bindingId: string,
    actionName: string,
    actingPrincipalId: string | null,
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-14 — the bound principal of the
    // RESOLVED binding (NULL = workspace-shared), for the cross-principal audit signal.
    // Known on the by-kind path (from ConnectionResolver); `undefined` on the by-id path
    // (the dispatcher resolves the binding internally) ⇒ omitted from the ctx.
    boundPrincipalId?: string | null,
  ): Promise<void> {
    if (!req.principal || !req.ctx) { res.status(401).json(ApiResponse.authenticationProblem(req.path)); return; }

    // The hot-load registers tools with `args` as the agent's tool input.
    // Tests post `{ input: <body> }` to make the wire shape explicit; both
    // shapes are accepted to keep direct curl debugging ergonomic.
    const rawInput = (req.body && typeof req.body === 'object' && 'input' in (req.body as object))
      ? (req.body as { input: unknown }).input
      : req.body;

    // requireRole resolved req.principal — `req.principal.id` is identity.principals.id
    // for both humans (via user_id lookup) and agents (carried in the JWT).
    const principalId = req.principal.id;

    // Action Gate (ACTION-APPROVAL-GATE.md): every dispatch through this route is
    // gated at the commit point. Humans are self-authorizing (the gate lets them
    // through); an agent's consequential action is held for approval per the
    // workspace's AutonomyDial. channelId, when the MCP caller supplies it, routes
    // the approval card + the wake-on-decision back to the originating channel.
    const channelId =
      typeof (req.body as { channelId?: unknown })?.channelId === 'string'
        ? (req.body as { channelId: string }).channelId
        : undefined;
    // next-UX P2 (goal spine) — worker-injected on the MCP path (asTools, like wakerAssertion);
    // a held approval stamps it so goal rollups count gates. Advisory, never authz.
    const goalId =
      typeof (req.body as { goalId?: unknown })?.goalId === 'string'
        ? (req.body as { goalId: string }).goalId
        : undefined;
    const autonomy = await this.loadAutonomyPosture(req.ctx.workspaceId);

    // T0-2 / F6 / §10.4 — resolve the agent's effective context egress scope so the dispatcher can
    // enforce the clamp (read-only/draft can't act; special-category can't drive money/destructive;
    // an outbound needs a sendable context). null for ungoverned agents (no context grants) ⇒ the
    // check is skipped (non-breaking); humans are self-authorizing → never scoped.
    const egressScope = req.principal.type === 'agent'
      ? (await new PostgresContextGrantRepository(this.db).egressScope(principalId)) ?? undefined
      : undefined;

    // D-GOAL-8 — if an AGENT action serves a goal over its boundary, the dispatcher (1) escalates a
    // would-be-allowed consequential action to approval on a breach (budget/deadline), and (2) HARD-STOPS
    // it when the COST BUDGET is exhausted (CONDUCTOR-LOOP §G4). Resolved here from goalId, like egressScope;
    // humans are self-authorizing → skipped. Best-effort: a resolution error never blocks the dispatch.
    let goalBoundaryBreached = false;
    let goalBudgetExhausted = false;
    if (req.principal.type === 'agent' && goalId) {
      try {
        const sig = await resolveGoalBoundarySignal(this.db, goalId, new Date().toISOString());
        goalBoundaryBreached = sig.breached;
        goalBudgetExhausted = sig.budgetExhausted;
      } catch { goalBoundaryBreached = false; goalBudgetExhausted = false; }
    }

    const result = await dispatchConnectorAction(
      { db: this.db },
      {
        workspaceId: req.ctx.workspaceId,
        bindingId,
        actionName,
        input: rawInput,
        principalId,
        actingPrincipalId,
        gate: {
          principalType: req.principal.type,
          requesterId: principalId,
          approvals: new ActionApprovalRepository(this.db),
          grants: new ActionGrantRepository(this.db),
          autonomy,
          channelId,
          goalId,
          egressScope,
          goalBoundaryBreached,
          goalBudgetExhausted,
        },
      },
    );

    // §12 Q6 — record every connector-action invocation as access-control
    // evidence: actor = principal, connection = bindingId, action = name. The
    // ctx deliberately omits the action input + the decrypted credential (the
    // credential never crosses the agent boundary; logging the input could leak
    // sensitive args). Best-effort — a failed audit row never breaks dispatch.
    // A held/denied action did NOT execute — record it as a gate decision, not an
    // 'ok' run nor an 'error'. 'denied' is the closest audit outcome (the attempt
    // was not permitted to proceed as-is).
    // D-CPBH-14 — a cross-principal mismatch is a DENIAL (the decision-ledger signal), not a
    // generic 'error'. Group it with the gate outcomes so the audit row reads `denied`.
    const denied = result.ok === false && (
      result.code === 'approval-required' ||
      result.code === 'approval-in-flight' ||
      result.code === 'gate-denied' ||
      result.code === 'principal-binding-mismatch'
    );
    void this.audit?.emit({
      workspaceId: req.ctx.workspaceId,
      principalId,
      primitive: AUDIT_PRIMITIVES.CONNECTOR_ACTION,
      ctx: {
        connectionId: bindingId,
        action: actionName,
        // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-14 — the cross-principal access
        // signal: WHO the agent acted on behalf of (acting) + WHOSE binding it used (bound,
        // NULL = workspace-shared). This is the per-person decision ledger (#36) — one audit
        // surface, no parallel table.
        acting_principal_id: actingPrincipalId,
        ...(boundPrincipalId !== undefined ? { bound_principal_id: boundPrincipalId } : {}),
        ...(result.ok === false && result.riskCategory ? { riskCategory: result.riskCategory } : {}),
        ...(result.ok === false && result.approvalId ? { approvalId: result.approvalId } : {}),
      },
      outcome: result.ok ? 'ok' : denied ? 'denied' : 'error',
    });

    // NOTIFICATION-ENGINE — the "user integration" signal. An agent's connector
    // action failed because either the connector isn't connected ('connection-not-
    // active' → "connect X") or its OAuth token refresh failed, i.e. access expired
    // at the provider ('credential-refresh-failed' → "reconnect X — access expired",
    // the proactive re-auth nudge). Both surface a real notification (push + email +
    // inbox) deep-linked to /manage/connectors. Dedup per (type, kind, day) so a
    // dispatch retry loop can't spam; in-process + best-effort so it never touches
    // the agent's response.
    if (
      result.ok === false &&
      this.notificationsIngest &&
      req.ctx &&
      (result.code === 'connection-not-active' || result.code === 'credential-refresh-failed')
    ) {
      const kind = String(req.params.kind ?? '').trim();
      if (kind) {
        const expired = result.code === 'credential-refresh-failed';
        const type = expired ? 'connector.revoked' : 'connector.needs_auth';
        const ymd = new Date().toISOString().slice(0, 10);
        void this.notificationsIngest.ingestEvent(
          {
            type,
            class: 'mention',
            workspaceId: req.ctx.workspaceId,
            actor: { type: 'agent', id: principalId },
            needs_judgment: true,
            priority: expired ? 'high' : 'normal',
            emittedAt: new Date().toISOString(),
          },
          `${type}:${kind}:${ymd}`,
          { connectorKind: kind, reason: result.code },
        ).catch(() => { /* best-effort — durable truth is the dispatch result */ });
      }
    }

    // NOTIFICATION-ENGINE — connector.action HOLDS are raised by the dispatcher's gate
    // (the raw approvals.create), NOT ConnectorsController.createApproval, so the
    // off-app `gate.needs_approval` notification (push + email + inbox + Approve/Deny)
    // was never firing for the MOST COMMON approval kind. Emit it on `approval-required`.
    // (A re-dispatch of a still-pending hold ALSO returns `approval-required`, so this
    // can re-fire — but notifyRequested uses a stable eventId `gate:<approvalId>`, and
    // ingestEvent dedups on (ws,user,event_ref), so the duplicate inserts/pushes nothing.
    // The in-flight code is only for already-approved/carrying-out, not a pending re-hit.)
    // Best-effort + fire-and-forget — never affects the agent's 202.
    if (result.ok === false && result.code === 'approval-required' && result.approvalId && this.approvalNotifier) {
      const notifier = this.approvalNotifier;
      void new ActionApprovalRepository(this.db)
        .get(result.approvalId)
        .then((rec) => (rec ? notifier.notifyRequested(rec) : undefined))
        .catch(() => { /* best-effort */ });
    }

    if (result.ok) {
      // Off-app alert: this success consumed a signed mandate (an autonomous
      // payment) → tell the operator (money.spent → in-app inbox). Best-effort,
      // fire-and-forget — the payment already happened; an alert hiccup must
      // never change the response the agent receives.
      if (result.mandateSpend && req.ctx) {
        void this.mandateSpendPublisher
          ?.publish(req.ctx.workspaceId, result.mandateSpend)
          .catch(() => { /* swallow — the durable record is grant_debit */ });
      }
      // Auto-idempotency: a repeat dispatch of an already-executed approval
      // returns the prior result with `code:'idempotent-executed'` so the
      // agent can recognize "we already did this — here's the result" instead
      // of expecting a fresh execution.
      const payload: Record<string, unknown> = { data: result.data };
      if (result.widget !== undefined) payload.widget = result.widget;
      if (result.code === 'idempotent-executed') {
        payload.idempotent = true;
        payload.approvalId = result.approvalId;
      }
      res.json(ApiResponse.success(payload));
      return;
    }
    // The action was held for human approval — 202 Accepted, not an error. The
    // agent sees a structured pending result and LEAVES the execution loop; the
    // platform runs the held action server-side once a human approves (D-AG-5).
    if (result.code === 'approval-required') {
      res.status(202).json(
        ApiResponse.success({
          status: 'pending_approval',
          approvalId: result.approvalId,
          riskCategory: result.riskCategory,
          message: result.message,
          // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — pass WHOSE account the
          // held action touches to the agent so its INLINE approval card shows it (the surface the
          // operator decides on); the ApprovalDock already has it via the persisted action.
          ...(result.actingScope ? { actingScope: result.actingScope } : {}),
          ...(result.actingAccountEmail ? { actingAccountEmail: result.actingAccountEmail } : {}),
        }),
      );
      return;
    }
    // Auto-idempotency: the agent re-dispatched while a prior approval for the
    // same input shape is still moving through carrying-out → executed. Return
    // 202 with a distinct status flag so the agent can recognize "you already
    // have this in flight" instead of treating it as a fresh hold.
    if (result.code === 'approval-in-flight') {
      res.status(202).json(
        ApiResponse.success({
          status: 'approval_in_flight',
          approvalId: result.approvalId,
          riskCategory: result.riskCategory,
          message: result.message,
        }),
      );
      return;
    }
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-13 — anti-enumeration on the by-id path:
    // an AGENT that names a foreign member's personal bindingId must not learn it exists.
    // Collapse the rich `principal-binding-mismatch` (the dispatcher's checkScope verdict, already
    // recorded as a `denied` audit row above) to the byte-identical no-binding 404. A human who
    // explicitly named the id still gets the honest 403 (DISPATCH_HTTP_STATUS maps it).
    if (result.code === 'principal-binding-mismatch' && req.principal.type === 'agent') {
      return noBinding(res);
    }
    // Map dispatcher refusal code → HTTP status + RFC7807 problem detail.
    const status = DISPATCH_HTTP_STATUS[result.code];
    const titles: Record<number, string> = {
      400: 'Bad Request',
      403: 'Forbidden',
      404: 'Not Found',
      410: 'Gone',
      500: 'Internal Server Error',
      502: 'Bad Gateway',
    };
    res.status(status).json(ApiResponse.problemDetails(result.code, titles[status] ?? 'Error', status, result.message, req.path)); return;
  }

  /** Read the workspace's AutonomyDial posture for the Action Gate. Runs in the
   *  request's RLS-bound scope. A missing row (or a row predating a newer axis)
   *  is filled via withAutonomyDefaults() — the SAME defaulting the dial UI uses
   *  in PostgresAutonomyRepository.get() — so the gate and the UI agree on what
   *  an un-set workspace does (outbound/releases run auto; money stays floored).
   *  A query error fails closed: undefined ⇒ the gate holds. */
  private async loadAutonomyPosture(workspaceId: string): Promise<AutonomyPosture | undefined> {
    try {
      const r = await this.db.query<{ posture: AutonomyPosture }>(
        `SELECT posture FROM workspace.workspace_autonomy WHERE workspace_id = $1`,
        [workspaceId],
      );
      return withAutonomyDefaults(r.rows[0]?.posture);
    } catch {
      return undefined;
    }
  }

  // ── Action approvals (ACTION-APPROVAL-GATE.md P3 — the resolve surface) ─────
  /** POST /v1/workspaces/:workspaceId/approvals/:id/resolve
   *
   *  The human decision point for a held connector action. requireHuman() at the
   *  route boundary makes approving a human-only floor (capabilities
   *  `approval.resolve`). On approve the PLATFORM executes the held action
   *  server-side (D-AG-5) and returns the executed record — the agent never
   *  re-performs it. Idempotent: a replayed resolve returns changed:false. */
  /** POST /v1/workspaces/:workspaceId/approvals — agent-RAISED approval (NDB-0 KV→PG drain).
   *
   *  The PG-write half of the approval consolidation: the in-sandbox approval_request /
   *  request_agent tools POST here instead of writing the legacy AGENT_APPROVALS KV, so
   *  hire / workflow.activate / adhoc approvals land in the SAME action_approval
   *  system-of-record as connector gates. Class A write — the caller IS the requesting
   *  agent; `workspaceId` + `requesterId` are SERVER-derived (req.ctx + req.principal.id,
   *  never the body) and `backend` is forced 'pg'.
   *
   *  SECURITY — server-execute kinds (connector.action, records.action) are REJECTED:
   *  the platform mints those at the gated dispatch itself (actionDispatcher); accepting
   *  them here would let an agent stage an arbitrary replayable action for the platform
   *  to execute on approve. Approver notify + the inline card stay with the raising tool
   *  (it owns the channel plane); this endpoint persists + announces the transition.
   *  Idempotent via idempotencyKey (R21 partial-unique; a retry returns the original row). */
  async createApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const parsed = AGENT_APPROVAL_CREATE_BODY.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-approval-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const repo = new ActionApprovalRepository(this.db);
    const record = await repo.create({
      ...parsed.data,
      workspaceId: req.ctx.workspaceId,
      requesterId: req.principal.id,
      backend: 'pg',
    });
    // Announce only while awaiting a decision — an idempotency-deduped replay of an
    // already-terminal row must not re-broadcast 'pending'.
    if (record.status === 'pending') void this.approvalNotifier?.notifyRequested(record);
    res.status(201).json(ApiResponse.success({ approval: record }));
  }

  /** POST /v1/workspaces/:workspaceId/approvals/seed — HITL / training-harness seed
   *  surface (CR-approval-state-seed-surface). Mints a PENDING approval with an
   *  EXPLICIT requesterId, so a SOLO probe can fetch (approval_get) / resolve
   *  (approval_resolve) a real approver-side queue. The agent's approval tools are
   *  self-scoped (requesterId === agentId, D-AP-25) and read PG (NDB-0 system-of-
   *  record) — so the seed MUST land in action_approval with requesterId set to the
   *  target agent. Distinct from createApproval (which stamps requesterId = the
   *  caller); this accepts requesterId for staging. Human-only at the route: an
   *  in-sandbox agent JWT can never forge an approval as another principal. */
  async seedApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const parsed = z.object({
      summary: z.string().min(1).max(8000),
      requesterId: z.string().min(1),
      riskCategory: z.enum(['money', 'outbound', 'destructive', 'access', 'org', 'release', 'data']).optional(),
      gateLevel: z.enum(['review', 'approval', 'human-only']).optional(),
      channelId: z.string().min(1).optional(),
      intendedApproverPrincipalId: z.string().min(1).optional(),
      // next-UX P2 (goal spine) — optionally attribute the seeded approval to a goal, so a goal's
      // hub feed + rollup light up for goal-observation training (the repo already persists goal_id).
      goalId: z.string().min(1).optional(),
    }).strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-approval-seed-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const d = parsed.data;
    const repo = new ActionApprovalRepository(this.db);
    const record = await repo.create({
      workspaceId: req.ctx.workspaceId,
      requesterId: d.requesterId,
      action: { kind: 'adhoc', summary: d.summary },
      riskCategory: d.riskCategory ?? 'money',
      gateLevel: d.gateLevel ?? 'approval',
      evidence: { summary: d.summary },
      expiresAt: approvalExpiry(),
      backend: 'pg',
      ...(d.channelId ? { channelId: d.channelId } : {}),
      ...(d.intendedApproverPrincipalId ? { intendedApproverPrincipalId: d.intendedApproverPrincipalId } : {}),
      ...(d.goalId ? { goalId: d.goalId } : {}),
    });
    res.status(201).json(ApiResponse.success({ approval: record }));
  }

  async resolveApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('approval-id-required', 'Bad Request', 400, 'approval id required', req.path)); return; }
    const parsed = z
      .object({ decision: z.enum(['approve', 'deny']), reason: z.string().max(2000).optional() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-resolve-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const service = new ActionApprovalService(this.db);
    const outcome = await service.resolveAndMaybeExecute(
      id,
      parsed.data.decision,
      req.principal.id,
      parsed.data.reason,
    );
    if (!outcome.record) {
      res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found`, req.path)); return;
    }
    // SOTA hire path — when an agent.hire row actually flipped, drive it to its terminal PG
    // state synchronously (carrying-out → s2s provision → executed/failed) so the agent is
    // created on THIS click and the card animates from one source of truth. The resolver owns
    // its own notifications (transition + resolved). Other kinds keep the plain resolved-notify.
    // AWAITED so the HTTP response carries the resolved state; the resolver never throws.
    let finalRecord = outcome.record;
    if (outcome.changed && outcome.record.action.kind === 'agent.hire' && this.hireResolver) {
      finalRecord = await this.hireResolver.resolve(outcome.record, parsed.data.decision);
    } else if (outcome.changed) {
      // Wake the requester + post a channel receipt — best-effort; never blocks the response.
      void this.approvalNotifier?.notifyResolved(outcome.record);
    }
    res.json(
      ApiResponse.success({
        approval: finalRecord,
        changed: outcome.changed,
        executed: outcome.executed,
      }),
    );
  }

  /** POST /v1/workspaces/:workspaceId/approvals/:id/peer-resolve — agent resolution of a
   *  PEER-raised judgment gate (NDB-0 KV→PG drain). The legacy in-sandbox authority check
   *  (named-approver-or-Oracle, mcp resolveApproval) moved server-side as the pure
   *  evaluatePeerResolve — PLUS the tightening the KV path never had: the money/destructive
   *  floor stays human-only even for a named agent approver. Humans use the human-only
   *  /resolve route; this one backs the agent-side approval_resolve tool. Only
   *  connector.action is server-executable, so resolving adhoc/hire/workflow rows here
   *  decides WITHOUT executing (the requester re-performs on approve — adhoc semantics). */
  async peerResolveApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('approval-id-required', 'Bad Request', 400, 'approval id required', req.path)); return; }
    const parsed = z
      .object({ decision: z.enum(['approve', 'deny']), reason: z.string().max(2000).optional() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-resolve-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const repo = new ActionApprovalRepository(this.db);
    const record = await repo.getById(id);
    if (!record) {
      res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found`, req.path)); return;
    }
    const verdict = evaluatePeerResolve(record, req.principal);
    if (!verdict.allow) {
      res.status(403).json(ApiResponse.problemDetails(
        'approval-peer-resolve-forbidden', 'Forbidden', 403, verdict.detail, req.path,
        { code: verdict.code === 'floor_human_only' ? IDENTITY_ERROR_CODES.HUMAN_ONLY_PRIMITIVE : IDENTITY_ERROR_CODES.AGENT_FORBIDDEN },
      )); return;
    }
    const service = new ActionApprovalService(this.db);
    const outcome = await service.resolveAndMaybeExecute(id, parsed.data.decision, req.principal.id, parsed.data.reason);
    if (!outcome.record) {
      res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found`, req.path)); return;
    }
    if (outcome.changed) {
      void this.approvalNotifier?.notifyResolved(outcome.record);
    }
    res.json(ApiResponse.success({ approval: outcome.record, changed: outcome.changed, executed: outcome.executed }));
  }

  /** POST /v1/workspaces/:workspaceId/approvals/:id/retract — the requester retracts its
   *  OWN pending approval (D-AP-11; backs the agent-side approval_cancel tool on the PG
   *  store). Requester identity is verified IN SQL (repo.cancel matches requester_id =
   *  the caller's principal) — not trusted from the body. Distinct from the operator's
   *  human-only /cancel (which may cancel ANY pending row + cascades grant revocation;
   *  no grant exists pre-decision, so no cascade is needed here). */
  async retractApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('approval-id-required', 'Bad Request', 400, 'approval id required', req.path)); return; }
    const parsed = z.object({ reason: z.string().max(2000).optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-cancel-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const repo = new ActionApprovalRepository(this.db);
    const outcome = await repo.cancel(id, req.principal.id, parsed.data.reason);
    if (!outcome.record) {
      // Not found OR not the requester — indistinguishable by design (no existence oracle
      // for other agents' approvals beyond the member-readable list).
      res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found (or not yours to retract)`, req.path)); return;
    }
    if (outcome.changed) {
      void this.approvalNotifier?.notifyCancelled(outcome.record);
    }
    res.json(ApiResponse.success({ approval: outcome.record, changed: outcome.changed }));
  }

  /** GET /v1/workspaces/:workspaceId/approvals[?status=pending|resolved|all]
   *
   *  `pending` (default) → the operator inbox. `resolved`/`all` → the decision
   *  log (P5): every record carries its full audit trail for Art.14 evidence.
   *  Class A read (member): agents may observe what's awaiting a human so they
   *  don't re-raise. */
  async listApprovals(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionApprovalRepository(this.db);
    const status = String(req.query.status || 'pending');
    const rows =
      status === 'all'
        ? await repo.list()
        : status === 'resolved'
          ? await repo.list({ status: ['approved', 'denied', 'expired', 'executed', 'failed', 'cancelled'] })
          : await repo.listPending();
    res.json(ApiResponse.success({ approvals: rows }));
  }

  /** GET /v1/workspaces/:workspaceId/approvals/:id — single record (card refresh). */
  async getApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    const repo = new ActionApprovalRepository(this.db);
    const record = await repo.getById(id);
    if (!record) { res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found`, req.path)); return; }
    res.json(ApiResponse.success({ approval: record }));
  }

  /** POST /v1/workspaces/:workspaceId/approvals/:id/cancel
   *
   *  Operator-initiated cancel of a pending approval. Cascades to revoke any
   *  standing grant created from this approval (orphaned standing access is
   *  worse than no grant at all). Human-only floor; agents use the agent-side
   *  approval_cancel MCP tool which operates on the KV path. */
  async cancelApproval(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('approval-id-required', 'Bad Request', 400, 'approval id required', req.path)); return; }
    const parsed = z.object({ reason: z.string().max(2000).optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-cancel-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const service = new ActionApprovalService(this.db);
    const outcome = await service.cancelAndCascade(id, req.principal.id, parsed.data.reason);
    if (!outcome.record) {
      res.status(404).json(ApiResponse.problemDetails('approval-not-found', 'Not Found', 404, `approval ${id} not found`, req.path)); return;
    }
    res.json(ApiResponse.success({
      approval: outcome.record,
      changed: outcome.changed,
      grantsRevoked: outcome.grantsRevoked,
    }));
  }

  /** GET /v1/workspaces/:workspaceId/grants — list active standing grants in
   *  this workspace. Class A (member): operators see all grants in the
   *  workspace so they can revoke; agents see only their own. D-AP-25 self-scope
   *  is enforced SERVER-SIDE here (was client-side-only), keyed by the SAME
   *  principal id the dispatcher consumes against — req.principal.id =
   *  identity.principals.id, NOT the agent metadata id — so an agent calling the
   *  API directly can't enumerate peers' authorities. Human ?requesterId= optional. */
  async listGrants(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    const requesterId = scopeRequesterId(req);
    const grants = await repo.listActive({ workspaceId: req.ctx.workspaceId, requesterId });
    res.json(ApiResponse.success({ grants }));
  }

  /** POST /v1/workspaces/:workspaceId/grants/:id/revoke
   *
   *  Revoke a single standing grant by id. Idempotent: revoking an already-
   *  revoked grant returns the existing row with changed=false. Human-only:
   *  an agent must not revoke its own permission (capability ladder). */
  async revokeGrant(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const id = String(req.params.id || '');
    if (!id) { res.status(400).json(ApiResponse.problemDetails('grant-id-required', 'Bad Request', 400, 'grant id required', req.path)); return; }
    const parsed = z.object({ reason: z.string().max(2000).optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-revoke-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    const grant = await repo.revoke({ grantId: id, revokedBy: req.principal.id, reason: parsed.data.reason });
    if (!grant) {
      res.status(404).json(ApiResponse.problemDetails('grant-not-found-or-already-revoked', 'Not Found', 404, `grant ${id} not found or already revoked`, req.path)); return;
    }
    res.json(ApiResponse.success({ grant, changed: true }));
  }

  /** POST /v1/workspaces/:workspaceId/mandates
   *
   *  Sign a spend mandate — a capped, standing authorization for an agent to
   *  move money inside an envelope (≤per-tx, ≤per-window, to allowed payees)
   *  WITHOUT a per-payment approval card. A mandate is a grant WITH a budget
   *  (source='signed'); the server-side gate meters every spend against it
   *  atomically. Human-only floor — signing spend authority is never delegable;
   *  the authenticated human IS the authorizer. (Step-up re-auth + a
   *  tamper-evident auth_hash are the D-MAND refinements.) */
  async createMandate(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    // Safety floor (cap + window + currency + named-payee allowlist) lives in
    // MANDATE_CREATE_SCHEMA so it's lockable by mandate-create-schema-test.
    const parsed = MANDATE_CREATE_SCHEMA.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-mandate-body', 'Bad Request', 400, parsed.error.message, req.path)); return;
    }
    // Defense-in-depth: a mandate only FIRES if the dispatcher can extract the
    // money (amount/currency/payee) from the action — i.e. the connector action
    // implements classifyAmount. Without it, the money-consume branch never runs,
    // every payment falls back to an approval card, and the signed mandate is
    // dead. Refuse to mint one the platform can't honor (the UI also only offers
    // mandate-capable connectors, but this is the real guard for API callers).
    const connector = getConnector(parsed.data.connectorKind as ConnectorKind);
    const action = (connector?.actions ?? []).find((a) => a.name === parsed.data.actionName);
    if (!action?.classifyAmount) {
      res.status(400).json(ApiResponse.problemDetails(
        'connector-not-mandate-capable', 'Bad Request', 400,
        `${parsed.data.connectorKind}.${parsed.data.actionName} does not support spend mandates yet (no money extraction) — the agent would raise an approval for each payment instead of spending against the mandate`,
        req.path,
      ));
      return;
    }
    // Resolve the operator-facing agent metadata id → the agent's principal id
    // (the dispatcher's consume key). SECURITY DEFINER fn (mig 152/156), granted
    // to the app role; returns no row for an unknown / non-agent id. Keeping
    // sign ⇄ consume ⇄ list all keyed by the SAME principal id is what makes a
    // signed mandate actually fire (see scopeRequesterId + the dispatcher).
    const resolved = await this.db.query<{ principal_id: string }>(
      `SELECT principal_id FROM identity.get_agent_principal_by_agent_id($1)`,
      [parsed.data.agentId],
    );
    const agentPrincipalId = resolved.rows[0]?.principal_id;
    if (!agentPrincipalId) {
      res.status(404).json(ApiResponse.problemDetails('agent-not-found', 'Not Found', 404, `no agent principal for agentId ${parsed.data.agentId}`, req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    try {
      const mandate = await repo.createSignedMandate({
        workspaceId: req.ctx.workspaceId,
        requesterId: agentPrincipalId,
        connectorKind: parsed.data.connectorKind,
        actionName: parsed.data.actionName,
        verb: parsed.data.verb,
        grantedBy: req.principal.id,
        authorizedBy: req.principal.id,
        amountCap: parsed.data.amountCap,
        windowCap: parsed.data.windowCap,
        windowKind: parsed.data.windowKind,
        currency: parsed.data.currency,
        payeeMatch: parsed.data.payeeMatch,
        expiresAt: parsed.data.expiresAt,
      });
      res.status(201).json(ApiResponse.success({ mandate }));
    } catch (e) {
      if ((e as { code?: string })?.code === '23505') {
        res.status(409).json(ApiResponse.problemDetails('mandate-exists', 'Conflict', 409, 'an active mandate already exists for this (agent, connector, action, verb) — revoke it first', req.path)); return;
      }
      throw e;
    }
  }

  /** GET /v1/workspaces/:workspaceId/mandates — active SIGNED mandates (the
   *  capped subset of grants), for the Mandate Center + the agent's mandate_list
   *  tool. Self-scoped SERVER-SIDE: an agent sees ONLY its own mandates, keyed by
   *  req.principal.id (= the principal the dispatcher consumes against), so the
   *  agent-facing tool returns exactly the authorities that would actually apply.
   *  A human operator sees all of the workspace's mandates, or ?requesterId= to
   *  scope to one principal. */
  async listMandates(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    const requesterId = scopeRequesterId(req);
    const all = await repo.listActive({ workspaceId: req.ctx.workspaceId, requesterId });
    const mandates = all.filter((g) => g.source === 'signed');
    // Enrich each mandate with the bound agent's display name so the operator's
    // Mandate Center shows "which agent" rather than a raw principal UUID
    // (requesterId is a principal id, not the agent metadata id). Best-effort: a
    // read the request can't see (RLS) just leaves agentDisplayName undefined and
    // the UI falls back to the connector.action label — never fails the list.
    const principalIds = [...new Set(mandates.map((m) => m.requesterId))];
    const names = new Map<string, string>();
    if (principalIds.length > 0) {
      try {
        const r = await this.db.query<{ id: string; display_name: string | null }>(
          `SELECT id, display_name FROM identity.principals WHERE id = ANY($1::uuid[])`,
          [principalIds],
        );
        for (const row of r.rows) if (row.display_name) names.set(row.id, row.display_name);
      } catch {
        /* RLS / read hiccup — names stay empty, UI falls back */
      }
    }
    const enriched = mandates.map((m) => ({ ...m, agentDisplayName: names.get(m.requesterId) }));
    res.json(ApiResponse.success({ mandates: enriched }));
  }

  /** GET /v1/workspaces/:workspaceId/mandates/:id/debits — the spend LEDGER for
   *  one mandate: every payment it made (newest first), each flagged `reversed`
   *  when the consume was later reversed. The operator's audit/reconciliation
   *  view. RLS scopes to the workspace; an agent additionally sees only its OWN
   *  mandate's ledger (it can't enumerate a peer's payments). */
  async listMandateDebits(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const grantId = req.params.id;
    if (!grantId) { res.status(400).json(ApiResponse.problemDetails('invalid-mandate-id', 'Bad Request', 400, 'mandate id required', req.path)); return; }
    // Agents are pinned to their own mandate (same self-scope rule as listMandates):
    // confirm ownership before exposing the ledger. Humans see any in-workspace.
    if (req.principal.type === 'agent') {
      const owns = await this.db.query(
        `SELECT 1 FROM workspace.action_grant WHERE id = $1 AND requester_id = $2 AND source = 'signed'`,
        [grantId, req.principal.id],
      );
      if (owns.rowCount === 0) { res.status(404).json(ApiResponse.problemDetails('mandate-not-found', 'Not Found', 404, 'no such mandate', req.path)); return; }
    }
    const repo = new ActionGrantRepository(this.db);
    const debits = await repo.listDebits(grantId);
    res.json(ApiResponse.success({ debits }));
  }

  /** GET /v1/workspaces/:workspaceId/review-log — the REVIEW-tier data-access
   *  trail: the terminal records logReview() lands for `data`-category connector
   *  actions (PII/CRM/doc reads + exports under human-on-the-loop). The operator's
   *  GDPR audit surface — which agent touched what data, when, with what outcome.
   *  Self-scoped: an agent sees only its OWN records (scopeRequesterId pins it);
   *  a human operator sees the whole workspace, or ?requesterId= for one agent.
   *  Enriched with the acting agent's display name (best-effort, RLS-graceful). */
  async listReviewLog(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionApprovalRepository(this.db);
    const requesterId = scopeRequesterId(req);
    // Keyset pagination: ?limit (default 50, cap 200) + an opaque ?cursor that
    // encodes the last row's (created_at, id). Decode defensively — a malformed
    // cursor falls back to the first page rather than 400-ing the audit surface.
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    let cursor: { createdAt: string; id: string } | undefined;
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    if (rawCursor) {
      try {
        const [createdAt, id] = Buffer.from(rawCursor, 'base64url').toString('utf8').split('\0');
        if (createdAt && id) cursor = { createdAt, id };
      } catch { /* malformed cursor → first page */ }
    }
    // Fetch one extra row to know whether another page exists without a COUNT(*).
    const records = await repo.listReviewRecords({ workspaceId: req.ctx.workspaceId, requesterId, limit: limit + 1, cursor });
    const hasMore = records.length > limit;
    const page = hasMore ? records.slice(0, limit) : records;
    const names = await this.principalDisplayNames(page.map((r) => r.requesterId));
    // Project only the fields the data-access log needs (drop the approval-card
    // machinery): when, who, what data-action, risk, outcome, evidence summary.
    const reviews = page.map((r) => ({
      id: r.id,
      at: r.executedAt ?? r.failedAt ?? r.createdAt,
      requesterId: r.requesterId,
      agentDisplayName: names.get(r.requesterId),
      connectorKind: r.action.connectorKind ?? null,
      actionName: r.action.actionName ?? null,
      summary: r.action.summary ?? null,
      riskCategory: r.riskCategory,
      status: r.status, // 'executed' | 'failed'
      failureDetail: r.failureDetail,
    }));
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? Buffer.from(`${last.createdAt}\0${last.id}`, 'utf8').toString('base64url')
      : null;
    res.json(ApiResponse.success({ reviews, nextCursor }));
  }

  /** GET /v1/workspaces/:workspaceId/payments — the workspace-wide Payments feed:
   *  every payment any signed mandate made (newest first, reversed-flagged),
   *  enriched with the acting agent's display name. Member read. */
  async listPayments(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    const payments = await repo.listRecentDebits(req.ctx.workspaceId);
    const names = await this.principalDisplayNames(payments.map((p) => p.requesterId));
    res.json(ApiResponse.success({ payments: payments.map((p) => ({ ...p, agentDisplayName: names.get(p.requesterId) })) }));
  }

  /** GET /v1/workspaces/:workspaceId/reservations/stale — the "needs attention"
   *  list: mandate spends reserved but never confirmed (likely crash-leaked),
   *  flagged by the sweep and not yet resolved. The operator verifies each at the
   *  provider then Confirms (keep) or Reverses (refund). Member read. */
  async listStaleReservations(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    const stale = await repo.listFlaggedReservations(req.ctx.workspaceId);
    const names = await this.principalDisplayNames(stale.map((s) => s.requesterId));
    res.json(ApiResponse.success({ reservations: stale.map((s) => ({ ...s, agentDisplayName: names.get(s.requesterId) })) }));
  }

  /** POST /v1/workspaces/:workspaceId/reservations/:dispatchId/resolve — the
   *  operator's verdict after checking the provider. Body { grantId, outcome }:
   *    - 'confirm' → the payment DID happen → stamp confirmed_at, keep the spend.
   *    - 'reverse' → the payment did NOT happen → reverseConsume, refund the budget.
   *  Both drop the row off the needs-attention list. Human-only: reversing frees
   *  money, an agent must not self-resolve its own leaked spend. */
  async resolveStaleReservation(req: AuthedReq, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path)); return;
    }
    const dispatchId = req.params.dispatchId;
    const parsed = z
      .object({ grantId: z.string().uuid(), outcome: z.enum(['confirm', 'reverse']) })
      .strict()
      .safeParse(req.body ?? {});
    if (!dispatchId || !parsed.success) {
      res.status(400).json(ApiResponse.problemDetails('invalid-resolve-body', 'Bad Request', 400, parsed.success ? 'dispatchId required' : parsed.error.message, req.path)); return;
    }
    const repo = new ActionGrantRepository(this.db);
    if (parsed.data.outcome === 'confirm') {
      await repo.confirmDispatch({ grantId: parsed.data.grantId, workspaceId: req.ctx.workspaceId, dispatchId });
      return void res.json(ApiResponse.success({ outcome: 'confirmed' }));
    }
    // reverse: look up the reserved +debit (amount/payee) for this dispatch, then refund.
    const stale = (await repo.listFlaggedReservations(req.ctx.workspaceId)).find(
      (s) => s.dispatchId === dispatchId && s.grantId === parsed.data.grantId,
    );
    if (!stale || stale.amount == null) {
      res.status(404).json(ApiResponse.problemDetails('reservation-not-found', 'Not Found', 404, 'no flagged reservation for that dispatch', req.path)); return;
    }
    const result = await repo.reverseConsume({
      grantId: parsed.data.grantId,
      workspaceId: req.ctx.workspaceId,
      amount: stale.amount,
      dispatchId,
      payee: stale.payee,
    });
    res.json(ApiResponse.success({ outcome: result.reversed ? 'reversed' : 'already-resolved' }));
  }

  /** Map a set of principal ids → display names (best-effort, RLS-graceful). The
   *  governance reads (mandates, review-log) key by principal id but show the
   *  human-readable agent name; a read the request can't see just omits a name. */
  private async principalDisplayNames(principalIds: string[]): Promise<Map<string, string>> {
    const ids = [...new Set(principalIds)];
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    try {
      const r = await this.db.query<{ id: string; display_name: string | null }>(
        `SELECT id, display_name FROM identity.principals WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      for (const row of r.rows) if (row.display_name) names.set(row.id, row.display_name);
    } catch {
      /* RLS / read hiccup — names stay empty, UI falls back */
    }
    return names;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** The OAuth callback URL — workspace-AGNOSTIC, so ONE redirect URI per
   *  connector kind (registered once with the provider) covers EVERY tenant.
   *  The workspace + principal ride in the signed `state` token (mintOAuthState),
   *  which the callback verifies as the sole authority — there is no
   *  `:workspaceId` in the path. `kind` stays in the path so the URI is
   *  self-describing and the operator registers one obvious URI per provider.
   *  Base from CONNECTORS_CALLBACK_BASE_URL (pin to the public host that fronts
   *  this API) else the request host. OAuth requires the authorize-time +
   *  token-exchange redirect_uri to match exactly, so oauthStart + oauthCallback
   *  both call this. */
  private callbackUrl(req: Request, kind: ConnectorKind): string {
    const override = appConfig.connectors.callbackBaseUrl;
    const base = override ?? `${req.protocol}://${req.get('host')}`;
    return `${base.replace(/\/+$/, '')}/v1/connectors/${encodeURIComponent(kind)}/oauth/callback`;
  }

  /** Label what KIND of Google account just connected, from the OIDC id_token's
   *  `hd` (hosted-domain) claim: present ⇒ a Google Workspace ORG account (value
   *  = the domain), absent ⇒ a PERSONAL @gmail.com. Returned as the binding's
   *  `tier_detected` so the operator sees it at a glance (and can tell whether to
   *  use the company-wide option instead). The id_token comes straight from
   *  Google's token endpoint over TLS in this same request, so it's trusted
   *  without re-verifying the signature. Returns undefined if no id_token (the
   *  `openid email` scopes weren't granted) so `tier_detected` is left untouched. */
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-8 — link a freshly-written vault secret to its
   *  now-existing binding row. The three server-side credential paths (createConnection / mockBind /
   *  deriveCredential) write the vault BEFORE the binding (so a binding never points at a missing
   *  ciphertext), so binding_id can't be set at INSERT time — back-fill it once the binding id is
   *  known. This makes migration-166's `ON DELETE CASCADE` real (principal-erase / member-leave
   *  destroys the token atomically). oauthCallback sets binding_id INLINE — its pending binding
   *  already exists — so it doesn't use this. */
  private async linkVaultToBinding(workspaceId: string, keyName: string, bindingId: string): Promise<void> {
    await this.db.query(
      `UPDATE workspace.vault_secrets SET binding_id = $1 WHERE workspace_id = $2 AND key_name = $3`,
      [bindingId, workspaceId, keyName],
    );
  }

  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D6 — extract the PROVIDER ACCOUNT identity from a
   *  token response so installed_for can record WHICH account consented (drift detection + the
   *  `/me` "Gmail · alice@firm.fr" rendering + the multi-account label). Google: parse the id_token
   *  (already in hand, no extra call). Other OAuth kinds need a per-provider /userinfo fetch —
   *  best-effort `undefined` here until each is wired (the install still succeeds; label stays null). */
  private extractProviderAccount(
    kind: string,
    tokenJson: { id_token?: unknown; [k: string]: unknown },
  ): { identifier: string; email?: string; displayName?: string } | undefined {
    if (kind === 'google_workspace' && typeof tokenJson.id_token === 'string') {
      try {
        const b64 = tokenJson.id_token.split('.')[1];
        if (!b64) return undefined;
        const json = Buffer.from(b64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        const c = JSON.parse(json) as { email?: unknown; name?: unknown };
        const email = typeof c.email === 'string' ? c.email : undefined;
        if (email) return { identifier: email, email, displayName: typeof c.name === 'string' ? c.name : undefined };
      } catch {
        /* malformed id_token — fall through to undefined (best-effort) */
      }
    }
    return undefined;
  }

  private describeGoogleAccount(idToken: unknown): string | undefined {
    if (typeof idToken !== 'string' || !idToken.includes('.')) return undefined;
    try {
      const payloadB64 = idToken.split('.')[1];
      if (!payloadB64) return undefined;
      const json = Buffer.from(payloadB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
      const claims = JSON.parse(json) as { hd?: unknown };
      return typeof claims.hd === 'string' && claims.hd
        ? `Workspace: ${claims.hd}`
        : 'Personal Google account';
    } catch {
      return undefined;
    }
  }

  /** POST form-encoded code exchange against the provider's token endpoint.
   *  Most OAuth 2.0 providers accept application/x-www-form-urlencoded; the
   *  three Phase 1 connectors (Stripe/Slack/GitHub) do. Provider-specific
   *  quirks (GitHub requires Accept: application/json, etc.) land per-connector
   *  in Phase 2; the v1 path is uniform. */
  private async exchangeCode(opts: {
    tokenUrl: string;
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }): Promise<{ access_token?: string; refresh_token?: string; [k: string]: unknown }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
    });
    const res = await fetch(opts.tokenUrl, {
      method: 'POST',
      headers: {
        // GitHub returns text/plain unless Accept is set. Slack + Stripe ignore.
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`provider returned ${res.status}: ${text.slice(0, 200)}`);
    }
    return (await res.json()) as { access_token?: string; refresh_token?: string };
  }
}
