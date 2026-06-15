// 🔴 PRESENTATION — Phase E inbound-webhook receiver.
//
// Pattern (per handoff §6C):
//   1. Look up the workspace via per-kind router (payload/header → binding)
//      OR via :bindingId-in-URL fallback.
//   2. Pull the binding's signing secret from the vault
//      (key_name = `connector:<kind>:<bindingId>:webhook_secret`).
//   3. Call kind.verify(secret, ctx) — false → 401 + audit, no further work.
//   4. Call kind.classify(ctx) → EventClass + reason.
//   5. Publish to NATS subject `t.<wsId>.events.<class>.<kind>` with the
//      normalized envelope; AutomationRunner subscribes downstream.
//   6. Write a row to workspace.connector_audit_log (source='webhook').
//   7. Return 202 Accepted with the binding_id + event_class.
//
// Raw body is REQUIRED for signature verification — the route mounts with
// express.raw({ type: '*/*' }) so req.body is a Buffer.

import type { Request, Response } from 'express';
import { ApiResponse, decryptSecret, encryptSecret, currentTraceHeaders, type AuthzRequest, type Database } from '@nomik/platform';
import type { Logger } from 'winston';
import { type NatsConnection, type JetStreamClient, JSONCodec, headers as natsHeaders } from 'nats';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { isFresh } from './webhooks/hmac';
import type { ConnectorKind } from './types';
import { liveEnv } from '../../infrastructure/config/environment';
import { CONNECTOR_KINDS } from './types';
import { getWebhookHandlers } from './webhooks/dispatcher';
import type { EventClass } from '@nomik/platform/events';
import {
  verifyWhatsappSignature,
  classifyWhatsappEvent,
  extractWhatsappRoutedChanges,
} from './adapters/whatsapp/webhook';

const jsonCodec = JSONCodec();

// Replay-window for HMAC-only providers that ship a timestamp but no event id:
// a signed body older than this is treated as a captured-and-replayed request.
// 5 min matches the Slack/Stripe-tolerance convention; signature is already
// verified, so this only narrows the window an attacker could replay within.
const WEBHOOK_FRESHNESS_SECONDS = 300;

interface NatsBus {
  nc?: NatsConnection;
  js?: JetStreamClient;
}

export interface InboundWebhookControllerDeps {
  db: Database;
  logger: Logger;
  /** Lazy NATS getter — tests pass a no-op; production wires the
   *  ConnectorsModule's WorkspaceNatsPool. */
  getBus?: (workspaceId: string) => Promise<NatsBus | null>;
}

export class InboundWebhookController {
  constructor(private readonly deps: InboundWebhookControllerDeps) {}

  /** GET /v1/webhooks/:workspaceId/:kind/:bindingId — Meta-style webhook
   *  verification challenge. WhatsApp / Facebook / Instagram send a GET
   *  with `?hub.mode=subscribe&hub.verify_token=<token>&hub.challenge=<echo>`
   *  before they'll accept the URL. We look up the binding's stored
   *  verify_token and echo `hub.challenge` as plaintext on match. No JWT —
   *  the verify_token is the authority. */
  async handleVerify(req: Request, res: Response): Promise<void> {
    const kind = req.params.kind as ConnectorKind | undefined;
    if (!kind || !(CONNECTOR_KINDS as readonly string[]).includes(kind)) {
      res.status(404).json(ApiResponse.problemDetails('unknown-kind', 'Not Found', 404, `connector kind "${kind}" is not registered`, req.path));
      return;
    }
    const workspaceId = (req.params.workspaceId as string | undefined) ?? null;
    const bindingId = (req.params.bindingId as string | undefined) ?? null;
    if (!workspaceId) {
      res.status(400).json(ApiResponse.problemDetails('workspace-id-missing', 'Bad Request', 400, 'workspaceId required in URL', req.path));
      return;
    }
    if (!bindingId) {
      res.status(400).json(ApiResponse.problemDetails('binding-id-missing', 'Bad Request', 400, 'bindingId required in URL', req.path));
      return;
    }

    const mode = String(req.query['hub.mode'] ?? '');
    const provided = String(req.query['hub.verify_token'] ?? '');
    const challenge = String(req.query['hub.challenge'] ?? '');
    if (mode !== 'subscribe') {
      res.status(400).json(ApiResponse.problemDetails('unsupported-hub-mode', 'Bad Request', 400,
        `hub.mode "${mode}" not supported; expected "subscribe"`, req.path));
      return;
    }
    if (!provided || !challenge) {
      res.status(400).json(ApiResponse.problemDetails('hub-params-missing', 'Bad Request', 400,
        'hub.verify_token and hub.challenge query params are required', req.path));
      return;
    }

    const row: { ciphertext: string | Buffer } | null = await this.deps.db.runInWorkspace({ workspaceId }, async () => {
      const b = await this.deps.db.query<{ id: string }>(
        `SELECT id FROM workspace.connector_binding
          WHERE id = $1 AND kind = $2 AND status = 'active'`,
        [bindingId, kind],
      );
      if (!b.rows[0]) return null;
      const s = await this.deps.db.query<{ ciphertext: string | Buffer }>(
        `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
        [workspaceId, `connector:${kind}:${bindingId}:webhook_secret`],
      );
      return s.rows[0] ?? null;
    });
    if (!row) {
      res.status(412).json(ApiResponse.problemDetails('webhook-secret-unset', 'Precondition Failed', 412,
        `no verify token registered for binding ${bindingId} — operator must POST .../webhook-secret with { verify_token } first`, req.path));
      return;
    }
    const wire = typeof row.ciphertext === 'string' ? row.ciphertext : row.ciphertext.toString('utf8');
    const { verifyToken } = parseWebhookSecretBlob(decryptSecret(wire, workspaceId));
    if (!verifyToken) {
      res.status(412).json(ApiResponse.problemDetails('verify-token-unset', 'Precondition Failed', 412,
        `binding ${bindingId} has a signing secret but no verify_token — POST .../webhook-secret with { verify_token } to register one`, req.path));
      return;
    }
    if (!constantTimeEqual(provided, verifyToken)) {
      await this.audit(workspaceId, bindingId, kind, 'signature_invalid', null, null).catch((err) => this.deps.logger.warn('inbound-webhook: audit insert failed', { outcome: 'signature_invalid', kind, err: (err as Error).message }));
      res.status(403).json(ApiResponse.problemDetails('verify-token-mismatch', 'Forbidden', 403,
        `hub.verify_token did not match the registered token`, req.path));
      return;
    }
    res.status(200).type('text/plain').send(challenge);
  }

  /** Publish a classified connector event onto the workspace NATS bus. The
   *  envelope shape is load-bearing — it must satisfy @nomik/platform/events
   *  EventEnvelopeSchema or AutomationRunner's safeParseEnvelope silently drops
   *  it (the commit-4a9a2a1 regression). Centralized here so the per-binding
   *  receiver (handle) and the app-level Tech-Provider receiver
   *  (handleWhatsappPlatform) can never drift apart. */
  private async publishClassifiedEvent(
    workspaceId: string,
    bindingId: string,
    kind: ConnectorKind,
    classified: { class: EventClass; reason: string; sourceEvent?: string },
    payload: Record<string, unknown>,
    /** Pre-resolved bus — the per-binding receiver resolves it ONCE (to gate the
     *  replay-claim on bus availability) and passes it here; other callers omit
     *  it and we resolve internally. */
    preResolvedBus?: NatsBus | null,
  ): Promise<{ subject: string; outcome: 'delivered' | 'publish_failed' }> {
    const subject = `t.${workspaceId}.events.${classified.class}.${kind}`;
    // Precise event identity for event-driven consumers (WorkflowEventTrigger,
    // automation rules): the raw provider event, kind-prefixed
    // (e.g. 'stripe.invoice.payment_failed'). Omitted when the adapter doesn't
    // surface a raw event name — consumers fall back to the coarse `type`.
    const sourceEvent = classified.sourceEvent ? `${kind}.${classified.sourceEvent}` : undefined;
    const envelope = {
      type: `${kind}.${classified.reason}`,
      class: classified.class,
      workspaceId,
      actor: { type: 'system' as const, id: `webhook:${kind}:${bindingId}` },
      needs_judgment: classified.class === 'approval',
      priority: 'normal' as const,
      emittedAt: new Date().toISOString(),
      ...(sourceEvent ? { sourceEvent } : {}),
      payload,
    };
    try {
      const bus = preResolvedBus !== undefined ? preResolvedBus : await this.deps.getBus?.(workspaceId);
      if (bus?.nc) {
        const h = natsHeaders();
        h.set('content-type', 'application/json');
        h.set('x-event-class', classified.class);
        h.set('x-connector-kind', kind);
        bus.nc.publish(subject, jsonCodec.encode(envelope), { headers: currentTraceHeaders(h) });
        return { subject, outcome: 'delivered' };
      }
      this.deps.logger.warn('inbound-webhook: NATS bus unavailable; event dropped', { subject, kind });
      return { subject, outcome: 'publish_failed' };
    } catch (err) {
      this.deps.logger.error('inbound-webhook: NATS publish failed', { err: (err as Error).message, subject });
      return { subject, outcome: 'publish_failed' };
    }
  }

  /** GET /v1/webhooks/whatsapp — Meta Tech-Provider (Model A) verification.
   *  ONE app-level URL for ALL tenants, so the verify token is platform-level
   *  (WHATSAPP_WEBHOOK_VERIFY_TOKEN env), NOT per-binding. No DB. */
  async handleWhatsappPlatformVerify(req: Request, res: Response): Promise<void> {
    const expected = liveEnv.whatsappWebhookVerifyToken();
    if (!expected) {
      res.status(412).json(ApiResponse.problemDetails('verify-token-unset', 'Precondition Failed', 412,
        'WHATSAPP_WEBHOOK_VERIFY_TOKEN is not configured on this deployment', req.path));
      return;
    }
    const mode = String(req.query['hub.mode'] ?? '');
    const provided = String(req.query['hub.verify_token'] ?? '');
    const challenge = String(req.query['hub.challenge'] ?? '');
    if (mode !== 'subscribe') {
      res.status(400).json(ApiResponse.problemDetails('unsupported-hub-mode', 'Bad Request', 400,
        `hub.mode "${mode}" not supported; expected "subscribe"`, req.path));
      return;
    }
    if (!provided || !challenge) {
      res.status(400).json(ApiResponse.problemDetails('hub-params-missing', 'Bad Request', 400,
        'hub.verify_token and hub.challenge query params are required', req.path));
      return;
    }
    if (!constantTimeEqual(provided, expected)) {
      res.status(403).json(ApiResponse.problemDetails('verify-token-mismatch', 'Forbidden', 403,
        'hub.verify_token did not match WHATSAPP_WEBHOOK_VERIFY_TOKEN', req.path));
      return;
    }
    res.status(200).type('text/plain').send(challenge);
  }

  /** POST /v1/webhooks/whatsapp — Meta Tech-Provider (Model A) receiver.
   *  ONE app-level URL; HMAC keyed by the platform App Secret
   *  (WHATSAPP_OAUTH_CLIENT_SECRET — Meta uses the same value for both OAuth
   *  and X-Hub-Signature-256). A single POST may batch changes for MULTIPLE
   *  tenants, so we resolve each change by its phone_number_id and fan out.
   *  Always 200 (even on unknown numbers) so Meta doesn't retry a payload we
   *  structurally can't route. */
  async handleWhatsappPlatform(req: Request, res: Response): Promise<void> {
    const appSecret = liveEnv.whatsappOauthClientSecret();
    if (!appSecret) {
      res.status(412).json(ApiResponse.problemDetails('app-secret-unset', 'Precondition Failed', 412,
        'WHATSAPP_OAUTH_CLIENT_SECRET is not configured on this deployment', req.path));
      return;
    }
    const rawBuffer: Buffer = req.rawBody instanceof Buffer
      ? req.rawBody
      : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    const headers = lowercaseHeaders(req.headers);

    if (!verifyWhatsappSignature(rawBuffer, headers['x-hub-signature-256'] ?? '', appSecret)) {
      res.status(401).json(ApiResponse.problemDetails('signature-invalid', 'Unauthorized', 401,
        'X-Hub-Signature-256 verification failed against the platform App Secret', req.path));
      return;
    }

    const payload = parsePayloadSafe(rawBuffer.toString('utf8'), headers);
    const routed = extractWhatsappRoutedChanges(payload as Parameters<typeof extractWhatsappRoutedChanges>[0]);

    let matched = 0;
    const results: Array<{ phone_number_id: string; event_class: string; reason: string }> = [];
    for (const { phoneNumberId, change } of routed) {
      // Pre-auth lookup: resolve the workspace from a bare phone_number_id BEFORE any
      // workspace context exists. The routing table is now RLS-FORCEd (mig 189 — D50),
      // so a direct read under the non-superuser app role returns 0; go through the
      // SECURITY DEFINER resolver — the one audited bypass for exactly this lookup.
      const r = await this.deps.db.query<{ workspace_id: string; binding_id: string }>(
        `SELECT workspace_id, binding_id FROM workspace.resolve_whatsapp_routing($1)`,
        [phoneNumberId],
      );
      const route = r.rows[0];
      if (!route) {
        this.deps.logger.warn('whatsapp-platform: no routing for phone_number_id', { phoneNumberId });
        continue;
      }
      matched++;
      const singleEntry = { entry: [{ changes: [change] }] };
      const classified = classifyWhatsappEvent(singleEntry);
      const providerEventId = extractProviderEventId((change.value as Record<string, unknown>) ?? {}, headers);
      const { outcome } = await this.publishClassifiedEvent(
        route.workspace_id, route.binding_id, 'whatsapp', classified,
        (change.value as Record<string, unknown>) ?? {},
      );
      await this.audit(route.workspace_id, route.binding_id, 'whatsapp', outcome, classified.class, providerEventId)
        .catch((err) => this.deps.logger.warn('whatsapp-platform: audit insert failed', { err: (err as Error).message }));
      results.push({ phone_number_id: phoneNumberId, event_class: classified.class, reason: classified.reason });
    }

    this.deps.logger.info('whatsapp-platform webhook processed', {
      changes: routed.length, matched, unmatched: routed.length - matched,
    });
    // 200 unconditionally — Meta marks the delivery done. Unrouted numbers are
    // logged but not an error we want retried.
    res.status(200).json(ApiResponse.success({ accepted: true, matched, total: routed.length, results }));
  }

  /** POST /v1/webhooks/:kind (no JWT — provider has none) */
  async handle(req: Request, res: Response): Promise<void> {
    const startedAt = Date.now();
    const kind = req.params.kind as ConnectorKind | undefined;
    if (!kind || !(CONNECTOR_KINDS as readonly string[]).includes(kind)) {
      res.status(404).json(ApiResponse.problemDetails('unknown-kind', 'Not Found', 404, `connector kind "${kind}" is not registered`, req.path));
      return;
    }
    const handlers = getWebhookHandlers(kind);
    if (!handlers) {
      res.status(404).json(ApiResponse.problemDetails('no-inbound-surface', 'Not Found', 404,
        `connector ${kind} does not have an inbound webhook surface`, req.path));
      return;
    }

    // setupMiddleware in server.ts captures rawBody for /v1/webhooks/*
    // paths via express.json({verify}) — that's what signature verifiers
    // hash. Augmentation lives at src/types/express-augment.d.ts so
    // req.rawBody is typed; the fallback handles tests + non-JSON
    // content-types.
    const rawBuffer: Buffer = req.rawBody instanceof Buffer
      ? req.rawBody
      : Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    const rawBody = rawBuffer.toString('utf8');
    const headers = lowercaseHeaders(req.headers);
    const payload = parsePayloadSafe(rawBody, headers);
    const formParams = parseFormParamsSafe(rawBody, headers);

    // 1. Workspace + binding resolution (both in URL per route shape).
    const workspaceId = (req.params.workspaceId as string | undefined) ?? null;
    const bindingIdParam = (req.params.bindingId as string | undefined) ?? null;
    if (!workspaceId) {
      res.status(400).json(ApiResponse.problemDetails('workspace-id-missing', 'Bad Request', 400, 'workspaceId required in URL', req.path));
      return;
    }
    if (!bindingIdParam) {
      res.status(400).json(ApiResponse.problemDetails('binding-id-missing', 'Bad Request', 400, 'bindingId required in URL', req.path));
      return;
    }
    let bindingId: string | null = bindingIdParam;

    // Bind the RLS GUC ourselves (the receiver has no JWT/requireRole
    // middleware to set ctx) so the workspaces / binding / vault reads
    // satisfy FORCEd RLS. Phase E C6 folds the erase-guard into the same
    // workspace-bound block so the is_archived read runs under the
    // workspace policy (otherwise the row is invisible to the app role).
    const lookup: { bindingId?: string; secretRow?: { ciphertext: string | Buffer } | null; error?: 'binding-not-found' | 'workspace-archived' }
      = await this.deps.db.runInWorkspace({ workspaceId }, async () => {
        // Phase E C6 — erase-guard. Refuse webhooks for archived workspaces
        // (D49 soft-archive flag the UI flips before invoking the GDPR
        // eraser). Returning 409 tells providers the resource is gone so
        // they mark the delivery dead instead of retrying forever.
        const w = await this.deps.db.query<{ is_archived: boolean }>(
          `SELECT is_archived FROM workspace.workspaces WHERE id = $1`,
          [workspaceId],
        );
        if (w.rows[0]?.is_archived === true) return { error: 'workspace-archived' };

        const r = await this.deps.db.query<{ id: string }>(
          `SELECT id FROM workspace.connector_binding
            WHERE id = $1 AND kind = $2 AND status = 'active'`,
          [bindingIdParam, kind],
        );
        const bid = r.rows[0]?.id ?? null;
        if (!bid) return { error: 'binding-not-found' };
        // 2. Fetch signing secret from vault (RLS-scoped).
        const sr = await this.deps.db.query<{ ciphertext: string | Buffer }>(
          `SELECT ciphertext FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
          [workspaceId, `connector:${kind}:${bid}:webhook_secret`],
        );
        return { bindingId: bid, secretRow: sr.rows[0] ?? null };
      });

    if (lookup.error === 'workspace-archived') {
      res.status(409).json(ApiResponse.problemDetails('workspace-archived', 'Conflict', 409,
        `workspace ${workspaceId} is archived; webhook refused`, req.path));
      return;
    }
    if (lookup.error === 'binding-not-found' || !lookup.bindingId) {
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, `no active ${kind} binding`, req.path));
      return;
    }
    bindingId = lookup.bindingId;
    const row = lookup.secretRow;
    if (!row) {
      res.status(412).json(ApiResponse.problemDetails('webhook-secret-unset', 'Precondition Failed', 412,
        `no signing secret registered for binding ${bindingId} — operator must POST /v1/workspaces/${workspaceId}/connectors/${kind}/${bindingId}/webhook-secret first`, req.path));
      return;
    }
    const wire = typeof row.ciphertext === 'string' ? row.ciphertext : row.ciphertext.toString('utf8');
    const { signingSecret } = parseWebhookSecretBlob(decryptSecret(wire, workspaceId));

    // 3. Verify signature.
    const fullUrl = `${req.protocol}://${req.get('host') ?? 'localhost'}${req.originalUrl ?? req.url}`;
    const verifyCtx = {
      rawBody: rawBuffer,
      headers,
      fullUrl,
      formParams,
      payload,
      method: req.method,
      requestUri: req.originalUrl ?? req.url,
    };
    // Tier 2: some verifiers are async (Google Workspace + Plaid fetch JWKS).
    // Awaiting a synchronous boolean is a no-op so sync verifiers stay fast.
    const ok = await handlers.verify(signingSecret, verifyCtx);
    if (!ok) {
      await this.audit(workspaceId, bindingId, kind, 'signature_invalid', null, null).catch((err) => this.deps.logger.warn('inbound-webhook: audit insert failed', { outcome: 'signature_invalid', kind, err: (err as Error).message }));
      res.status(401).json(ApiResponse.problemDetails('signature-invalid', 'Unauthorized', 401,
        `signature verification failed for ${kind} binding ${bindingId}`, req.path));
      return;
    }

    // 3b. Replay defense — derive a STABLE dedup id. Providers that ship an
    //     event id (Stripe, GitHub, …) dedup on it directly; HMAC-only
    //     providers (no event id) get a deterministic body-hash id PLUS a
    //     freshness window so a captured-and-replayed signed body is rejected
    //     once stale. The signature is already verified above, so an attacker
    //     can only replay a body Nomik itself signed — the window + body-hash
    //     dedup close that. (The dedup id is stored in provider_event_id; the
    //     unique index makes the claim authoritative.)
    const rawProviderEventId = extractProviderEventId(payload, headers);
    if (!rawProviderEventId) {
      const ts = extractEventTimestampSec(payload, headers);
      // Only enforce freshness when the provider actually shipped a timestamp —
      // a present-but-stale timestamp is a replayed capture. Absent timestamp
      // falls through to body-hash dedup (covers the audit-retention window).
      if (ts !== null && !isFresh(ts, WEBHOOK_FRESHNESS_SECONDS, Date.now())) {
        await this.audit(workspaceId, bindingId, kind, 'signature_invalid', null, null).catch((err) => this.deps.logger.warn('inbound-webhook: audit insert failed', { outcome: 'signature_invalid', kind, err: (err as Error).message }));
        res.status(409).json(ApiResponse.problemDetails('stale-webhook', 'Conflict', 409,
          `webhook timestamp is outside the ${WEBHOOK_FRESHNESS_SECONDS}s freshness window — refusing as a possible replay`, req.path));
        return;
      }
    }
    const dedupId = rawProviderEventId ?? `hmac:${createHash('sha256').update(rawBuffer).digest('hex')}`;

    // 4. Classify event — wrap in try/catch so a classifier throw lands in
    //    the audit log under the `classify_error` outcome instead of bubbling
    //    out as an unhandled exception. The provider gets a 422 + problem
    //    document; the operator sees the failure in the Triggers tab.
    let classified;
    try {
      classified = handlers.classify({ payload, headers, formParams });
    } catch (err) {
      await this.audit(workspaceId, bindingId, kind, 'classify_error', null, rawProviderEventId).catch((err) => this.deps.logger.warn('inbound-webhook: audit insert failed', { outcome: 'classify_error', kind, err: (err as Error).message }));
      this.deps.logger.warn('inbound-webhook: classifier threw', {
        err: (err as Error).message, kind,
      });
      res.status(422).json(ApiResponse.problemDetails('classify-failed', 'Unprocessable Entity', 422,
        `event classifier threw for kind=${kind}: ${(err as Error).message}`, req.path));
      return;
    }

    // 5. Claim-then-publish — idempotency is authoritative ON THE PUBLISH, not
    //    after it. We INSERT the dedup/audit row FIRST (ON CONFLICT DO NOTHING
    //    RETURNING) and only publish if the insert WON. A provider re-delivery
    //    of an already-delivered event loses the claim → we skip the NATS
    //    publish entirely, so a replay can never re-fire automations. (Pre-fix,
    //    publish ran BEFORE the dedup insert, so every retry re-fired.)
    //
    // The bus is resolved ONCE up front: we only claim (and thus dedup) when the
    // bus is actually available to publish to. A bus-DOWN event is NOT claimed —
    // it audits as publish_failed + returns Retry-After so the provider's retry
    // re-attempts rather than being silently deduped against a never-delivered
    // claim (we can't downgrade a claimed row — the app role has no UPDATE grant).
    const subject = `t.${workspaceId}.events.${classified.class}.${kind}`;
    const bus = await this.deps.getBus?.(workspaceId).catch(() => null) ?? null;
    if (!bus?.nc) {
      // No bus — record the miss (best-effort, no claim) and nudge a retry.
      await this.audit(workspaceId, bindingId, kind, 'publish_failed', classified.class, rawProviderEventId).catch((err) => {
        this.deps.logger.warn('inbound-webhook: audit insert failed', { err: (err as Error).message });
      });
      res.set('Retry-After', '60');
      this.deps.logger.warn('inbound-webhook: NATS bus unavailable; event not claimed (retry allowed)', { subject, kind });
      res.status(202).json(ApiResponse.success({
        accepted: true,
        binding_id: bindingId,
        event_class: classified.class,
        reason: classified.reason,
        subject,
      }));
      return;
    }

    const claimed = await this.claimEvent(workspaceId, bindingId, kind, 'delivered', classified.class, dedupId)
      .catch((err) => {
        this.deps.logger.warn('inbound-webhook: claim insert failed', { err: (err as Error).message });
        // A failed claim insert (transient DB error) must NOT silently swallow
        // the event — treat as "not yet delivered" so the provider retry can
        // re-attempt rather than us dropping it.
        return true;
      });
    if (!claimed) {
      // Replay of an already-recorded event — acknowledge without re-publishing.
      this.deps.logger.info('inbound-webhook: duplicate event suppressed', {
        workspaceId, kind, bindingId, dedupId,
      });
      res.status(202).json(ApiResponse.success({
        accepted: true,
        duplicate: true,
        binding_id: bindingId,
        event_class: classified.class,
        reason: classified.reason,
        subject,
      }));
      return;
    }

    const { outcome: publishOutcome } =
      await this.publishClassifiedEvent(workspaceId, bindingId, kind, classified, payload, bus);

    // 7. Response. Phase E C6: on publish_failed the receiver still
    //    returns 202 (D-PE-8: a 5xx would force providers to retry into
    //    the same broken pool), but the Retry-After hint nudges Stripe /
    //    GitHub / Slack to back off + retry in 60s. By then either the
    //    pool has reconnected or the workspace has fully erased — both
    //    drain the queue without us 5xx-ing the provider.
    if (publishOutcome === 'publish_failed') {
      res.set('Retry-After', '60');
    }
    // Phase E C9 — structured-log emit. One line per webhook with the
    // operator-relevant fields a log-shipper (Loki / Datadog / etc) can
    // route on. Operators read this via the /system-health endpoint; ops
    // teams read this via their log pipeline. Same data, two consumers.
    this.deps.logger.info('inbound webhook processed', {
      workspaceId,
      kind,
      bindingId,
      outcome: publishOutcome,
      classifyClass: classified.class,
      classifyReason: classified.reason,
      providerEventId: rawProviderEventId,
      dedupId,
      latencyMs: Date.now() - startedAt,
    });
    res.status(202).json(ApiResponse.success({
      accepted: true,
      binding_id: bindingId,
      event_class: classified.class,
      reason: classified.reason,
      subject,
    }));
  }

  /** POST /v1/workspaces/:workspaceId/connectors/:kind/:bindingId/webhook-secret
   *  Operator-facing: paste/rotate the signing secret a provider gave them
   *  when they registered our hook URL in the provider's UI. */
  async registerWebhookSecret(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path));
      return;
    }
    const ctx = req.ctx;
    const kind = req.params.kind as ConnectorKind | undefined;
    const bindingId = req.params.bindingId as string | undefined;
    if (!kind || !bindingId) {
      res.status(400).json(ApiResponse.problemDetails('bad-params', 'Bad Request', 400, 'kind + bindingId required in URL', req.path));
      return;
    }
    // Route mounts requireHuman → principal.id is the human's identity.principals row.
    const principalId = req.principal.id;
    const body = req.body as { secret?: unknown; verify_token?: unknown };
    const secret = typeof body?.secret === 'string' ? body.secret.trim() : '';
    const verifyToken = typeof body?.verify_token === 'string' ? body.verify_token.trim() : '';
    if (!secret) {
      res.status(400).json(ApiResponse.problemDetails('bad-payload', 'Bad Request', 400, 'body.secret (string) is required', req.path));
      return;
    }
    if (secret.length < 16) {
      res.status(400).json(ApiResponse.problemDetails('weak-secret', 'Bad Request', 400, 'signing secret must be at least 16 chars', req.path));
      return;
    }
    // verify_token is optional (only Meta-family providers need it) but if
    // supplied we hold it to the same floor as the signing secret.
    if (verifyToken && verifyToken.length < 16) {
      res.status(400).json(ApiResponse.problemDetails('weak-verify-token', 'Bad Request', 400,
        'verify_token must be at least 16 chars when provided', req.path));
      return;
    }

    // Confirm the binding exists + is active.
    const b = await this.deps.db.query<{ id: string }>(
      `SELECT id FROM workspace.connector_binding WHERE id = $1 AND workspace_id = $2 AND kind = $3 AND status = 'active'`,
      [bindingId, ctx.workspaceId, kind],
    );
    if (!b.rows[0]) {
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404,
        `no active ${kind} binding ${bindingId} in this workspace`, req.path));
      return;
    }

    const keyName = `connector:${kind}:${bindingId}:webhook_secret`;
    const blob: Record<string, string> = { secret };
    if (verifyToken) blob.verify_token = verifyToken;
    const ciphertext = encryptSecret(JSON.stringify(blob), ctx.workspaceId);

    // UPSERT: registering a secret + rotating both go through here.
    await this.deps.db.query(
      `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext, created_by_principal_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (workspace_id, key_name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
      [ctx.workspaceId, keyName, ciphertext, principalId],
    );

    res.status(200).json(ApiResponse.success({
      binding_id: bindingId,
      kind,
      webhook_url: `${req.protocol}://${req.get('host') ?? 'localhost'}/v1/webhooks/${ctx.workspaceId}/${kind}/${bindingId}`,
      rotated_at: new Date().toISOString(),
    }));
  }

  /** GET /v1/workspaces/:workspaceId/connectors/:kind/:bindingId/webhook-status
   *  Console Triggers tab uses this to show secret-set + last-triggered. */
  async webhookStatus(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path));
      return;
    }
    const ctx = req.ctx;
    const kind = req.params.kind as ConnectorKind | undefined;
    const bindingId = req.params.bindingId as string | undefined;
    if (!kind || !bindingId) {
      res.status(400).json(ApiResponse.problemDetails('bad-params', 'Bad Request', 400, 'kind + bindingId required', req.path));
      return;
    }
    const keyName = `connector:${kind}:${bindingId}:webhook_secret`;
    const sr = await this.deps.db.query<{ updated_at: Date | string | null }>(
      `SELECT updated_at FROM workspace.vault_secrets WHERE workspace_id = $1 AND key_name = $2`,
      [ctx.workspaceId, keyName],
    );
    // Surface BOTH webhook + manual sources so the operator sees their
    // test-fire + replay events alongside provider deliveries. The `source`
    // field lets the UI render a per-row badge ('webhook' / 'manual') and
    // hide replay actions on rows that can't be replayed.
    const ar = await this.deps.db.query<{
      id: string; delivered_at: Date | string; event_class: string | null;
      outcome: string; source: string;
    }>(
      `SELECT id::text, delivered_at, event_class, outcome, source
         FROM workspace.connector_audit_log
        WHERE workspace_id = $1 AND binding_id = $2
        ORDER BY delivered_at DESC LIMIT 50`,
      [ctx.workspaceId, bindingId],
    );
    res.json(ApiResponse.success({
      kind,
      binding_id: bindingId,
      webhook_url: `${req.protocol}://${req.get('host') ?? 'localhost'}/v1/webhooks/${ctx.workspaceId}/${kind}/${bindingId}`,
      secret_set: !!sr.rows[0],
      secret_updated_at: sr.rows[0]?.updated_at ?? null,
      recent_triggers: ar.rows.map((r) => ({
        id: r.id,
        at: r.delivered_at,
        event_class: r.event_class,
        outcome: r.outcome,
        source: r.source,
      })),
    }));
  }

  private async audit(
    workspaceId: string,
    bindingId: string,
    kind: ConnectorKind,
    outcome: 'delivered' | 'signature_invalid' | 'classify_error' | 'publish_failed',
    eventClass: string | null,
    providerEventId: string | null,
    source: 'webhook' | 'manual' | 'sync' = 'webhook',
  ): Promise<void> {
    // connector_audit_log has FORCE RLS; bind the GUC for the INSERT.
    await this.deps.db.runInWorkspace({ workspaceId }, async () => {
      await this.deps.db.query(
        `INSERT INTO workspace.connector_audit_log
           (workspace_id, binding_id, kind, source, outcome, event_class, provider_event_id, delivered_at)
         VALUES ($1, $2, $3, $7, $4, $5, $6, now())
         ON CONFLICT (workspace_id, binding_id, provider_event_id)
           WHERE provider_event_id IS NOT NULL
           DO NOTHING`,
        [workspaceId, bindingId, kind, outcome, eventClass, providerEventId, source],
      );
    });
  }

  /** Atomically CLAIM an inbound event for delivery: insert the audit/dedup row
   *  and report whether THIS call won. The partial unique index on
   *  (workspace_id, binding_id, provider_event_id) makes the claim authoritative
   *  — a replay (same dedupId) loses the race and gets `false`, so the caller
   *  skips the NATS publish entirely. The dedupId is always non-null here (the
   *  caller derives a body-hash for HMAC-only providers), so the partial index
   *  always applies. */
  private async claimEvent(
    workspaceId: string,
    bindingId: string,
    kind: ConnectorKind,
    outcome: 'delivered',
    eventClass: string | null,
    dedupId: string,
  ): Promise<boolean> {
    return this.deps.db.runInWorkspace({ workspaceId }, async () => {
      const r = await this.deps.db.query<{ id: string }>(
        `INSERT INTO workspace.connector_audit_log
           (workspace_id, binding_id, kind, source, outcome, event_class, provider_event_id, delivered_at)
         VALUES ($1, $2, $3, 'webhook', $4, $5, $6, now())
         ON CONFLICT (workspace_id, binding_id, provider_event_id)
           WHERE provider_event_id IS NOT NULL
           DO NOTHING
         RETURNING id`,
        [workspaceId, bindingId, kind, outcome, eventClass, dedupId],
      );
      return r.rows.length > 0;
    });
  }

  /** Tier 3.2 — POST /v1/workspaces/:wsId/connector-audit-log/:id/replay
   *
   *  Re-fire an event with the same class + kind + binding as a past audit
   *  log row. Useful after fixing a broken rule — the operator can re-emit
   *  an event from the timeline without waiting for the provider to send
   *  another.
   *
   *  Limitation (documented in the UI): the original payload is NOT stored
   *  on the audit row, so the replay uses a synthetic `{replay: true,
   *  replayed_from_audit_id: <id>}` payload. The class/kind/binding match
   *  the original so rules with class-only conditions fire identically;
   *  rules that match on payload fields will see the synthetic body.
   */
  async replayAuditEvent(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const auditId = String(req.params.id || '');
    if (!auditId || !/^\d+$/.test(auditId)) {
      res.status(400).json(ApiResponse.problemDetails('audit-id-required', 'Bad Request', 400, 'numeric audit id required', req.path));
      return;
    }
    // 1) Look up the audit row. RLS gates cross-tenant access.
    const auditR = await this.deps.db.runInWorkspace({ workspaceId }, async () =>
      this.deps.db.query<{
        id: string;
        binding_id: string;
        kind: ConnectorKind;
        event_class: 'approval' | 'mention' | 'threshold' | 'routine' | null;
        outcome: string;
      }>(
        `SELECT id::text, binding_id, kind, event_class, outcome
           FROM workspace.connector_audit_log
          WHERE workspace_id = $1 AND id = $2::bigint
          LIMIT 1`,
        [workspaceId, auditId],
      ),
    );
    const row = auditR.rows[0];
    if (!row) {
      res.status(404).json(ApiResponse.problemDetails('audit-row-not-found', 'Not Found', 404, 'audit row not found', req.path));
      return;
    }
    if (row.event_class === null) {
      res.status(422).json(ApiResponse.problemDetails('audit-row-no-class', 'Unprocessable Entity', 422,
        'audit row has no event_class (signature_invalid or pre-classify error) — cannot replay', req.path));
      return;
    }

    // 2) Reuse the test-fire path with the audit row's class + kind + bindingId.
    //    testFire validates the binding is still active and handles publish + audit.
    req.params.kind = row.kind;
    req.params.bindingId = row.binding_id;
    req.body = {
      eventClass: row.event_class,
      reason: 'replay',
      payload: { replay: true, replayed_from_audit_id: row.id },
    };
    return this.testFire(req, res);
  }

  /** Tier 3.1 — POST /v1/workspaces/:wsId/connectors/:kind/:bindingId/test-fire
   *
   *  Operator-initiated synthetic event. Skips signature verification but
   *  exercises every downstream stage: classify is bypassed (the operator
   *  provides the event class directly), then envelope → publish → audit
   *  → runner → broker → connector action handler. The operator sees the
   *  resulting `automation_execution` row in their Triggers tab, validating
   *  the binding works end-to-end before a real provider event arrives.
   *
   *  Auth: route is mounted with the regular workspaceContext middleware;
   *  req.ctx.workspaceId is bound, req.principal.id is verified.
   *
   *  Body: { eventClass?: 'approval' | 'mention' | 'threshold' | 'routine',
   *          payload?: Record<string, unknown>, reason?: string }
   *  All optional; defaults: class='routine', payload={test:true}, reason='test-fire'.
   *
   *  Response: 202 + { provider_event_id, subject, event_class, audit_id }.
   *  503 when no bus is wired (dev mode); 404 if binding missing.
   */
  async testFire(req: AuthzRequest, res: Response): Promise<void> {
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path));
      return;
    }

    const kind = req.params.kind as ConnectorKind | undefined;
    const bindingId = String(req.params.bindingId || '');
    if (!kind || !(CONNECTOR_KINDS as readonly string[]).includes(kind)) {
      res.status(404).json(ApiResponse.problemDetails('unknown-kind', 'Not Found', 404, `connector kind "${kind}" is not registered`, req.path));
      return;
    }
    if (!bindingId) {
      res.status(400).json(ApiResponse.problemDetails('binding-required', 'Bad Request', 400, 'binding id required', req.path));
      return;
    }

    const workspaceId = req.ctx.workspaceId;
    const body = (req.body as { eventClass?: string; payload?: Record<string, unknown>; reason?: string }) || {};
    const ALLOWED_CLASSES = ['approval', 'mention', 'threshold', 'routine'] as const;
    type AllowedClass = typeof ALLOWED_CLASSES[number];
    const eventClass: AllowedClass = (ALLOWED_CLASSES as readonly string[]).includes(body.eventClass ?? '')
      ? (body.eventClass as AllowedClass)
      : 'routine';
    const reason = typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : 'test-fire';
    const payload = (body.payload && typeof body.payload === 'object') ? body.payload : { test: true };

    // 1) Verify binding exists + is in this workspace + is active. RLS-scoped.
    const bindingR = await this.deps.db.runInWorkspace({ workspaceId }, async () =>
      this.deps.db.query<{ id: string; workspace_id: string; status: string }>(
        `SELECT id, workspace_id, status FROM workspace.connector_binding WHERE id = $1 AND kind = $2 LIMIT 1`,
        [bindingId, kind],
      ),
    );
    const binding = bindingR.rows[0];
    if (!binding || binding.workspace_id !== workspaceId) {
      res.status(404).json(ApiResponse.problemDetails('binding-not-found', 'Not Found', 404, 'binding not found', req.path));
      return;
    }
    if (binding.status !== 'active') {
      res.status(410).json(ApiResponse.problemDetails('connection-not-active', 'Gone', 410,
        `binding is ${binding.status}; test-fire is only available on active bindings`, req.path));
      return;
    }

    // 2) Build the same envelope shape the real receiver publishes.
    //    provider_event_id uses a 'test-fire-' prefix so audit log filters
    //    can distinguish operator-initiated firings from real provider calls.
    const providerEventId = `test-fire-${randomUUID()}`;
    const principalId = req.principal.id;
    const subject = `t.${workspaceId}.events.${eventClass}.${kind}`;
    const envelope = {
      type: `${kind}.${reason}`,
      class: eventClass,
      workspaceId,
      actor: { type: 'human' as const, id: principalId },
      needs_judgment: eventClass === 'approval',
      priority: 'normal' as const,
      emittedAt: new Date().toISOString(),
      payload: { ...payload, _test_fire: true, _provider_event_id: providerEventId },
    };

    // 3) Publish via the workspace bus. Mirrors the receiver's best-effort
    //    semantics — publish failure = audit row + non-blocking warning.
    let publishOutcome: 'delivered' | 'publish_failed' = 'delivered';
    try {
      const bus = await this.deps.getBus?.(workspaceId);
      if (bus?.nc) {
        const h = natsHeaders();
        h.set('content-type', 'application/json');
        h.set('x-event-class', eventClass);
        h.set('x-connector-kind', kind);
        h.set('x-test-fire', 'true');
        bus.nc.publish(subject, jsonCodec.encode(envelope), { headers: currentTraceHeaders(h) });
      } else {
        this.deps.logger.warn('test-fire: NATS bus unavailable; event dropped', { subject, kind, workspaceId });
        publishOutcome = 'publish_failed';
      }
    } catch (err) {
      this.deps.logger.error('test-fire: NATS publish failed', { err: (err as Error).message, subject });
      publishOutcome = 'publish_failed';
    }

    // 4) Audit (source='manual') — operator sees the firing in the Triggers
    //    tab alongside real deliveries, prefixed by provider_event_id so they
    //    know which row they fired.
    await this.audit(workspaceId, bindingId, kind, publishOutcome, eventClass, providerEventId, 'manual')
      .catch((err) => {
        this.deps.logger.warn('test-fire: audit insert failed', { err: (err as Error).message });
      });

    if (publishOutcome === 'publish_failed') {
      res.status(503).json(ApiResponse.problemDetails('bus-unavailable', 'Service Unavailable', 503,
        'NATS bus unavailable; the event was not published. Check the workspace NATS account seed + broker connectivity.', req.path));
      return;
    }
    res.status(202).json(ApiResponse.success({
      accepted: true,
      binding_id: bindingId,
      provider_event_id: providerEventId,
      subject,
      event_class: eventClass,
      reason,
    }));
  }
}

/** Parse a decrypted webhook-secret vault blob. Modern format is the JSON
 *  envelope `{ secret, verify_token? }`; we tolerate raw-string secrets for
 *  the small set of legacy rows written before the JSON envelope was
 *  introduced. */
function parseWebhookSecretBlob(decoded: string): { signingSecret: string; verifyToken: string | null } {
  try {
    const parsed = JSON.parse(decoded);
    if (parsed && typeof parsed === 'object') {
      const signingSecret = typeof parsed.secret === 'string' ? parsed.secret : decoded;
      const verifyToken = typeof parsed.verify_token === 'string' && parsed.verify_token.length > 0
        ? parsed.verify_token
        : null;
      return { signingSecret, verifyToken };
    }
  } catch { /* legacy raw-string */ }
  return { signingSecret: decoded, verifyToken: null };
}

/** Constant-time string compare. The provider-supplied verify_token must be
 *  compared without leaking length-or-prefix timing — Meta's verifier round-
 *  trips many tokens during onboarding, so a timing-leaky compare would
 *  invite probing. */
function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function lowercaseHeaders(h: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(h)) {
    if (Array.isArray(v)) out[k.toLowerCase()] = v[0];
    else out[k.toLowerCase()] = v;
  }
  return out;
}

function parsePayloadSafe(rawBody: string, headers: Record<string, string | undefined>): Record<string, unknown> {
  const ct = headers['content-type'] ?? '';
  if (!ct.includes('application/json')) return {};
  try { return JSON.parse(rawBody); } catch { return {}; }
}

function parseFormParamsSafe(rawBody: string, headers: Record<string, string | undefined>): Record<string, string> {
  const ct = headers['content-type'] ?? '';
  if (!ct.includes('application/x-www-form-urlencoded')) return {};
  const out: Record<string, string> = {};
  for (const pair of rawBody.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const k = eq < 0 ? decodeURIComponent(pair) : decodeURIComponent(pair.slice(0, eq).replace(/\+/g, ' '));
    const v = eq < 0 ? '' : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' '));
    out[k] = v;
  }
  return out;
}

function extractProviderEventId(payload: Record<string, unknown>, headers: Record<string, string | undefined>): string | null {
  // Common provider conventions:
  return (
    (typeof (payload as any)?.id === 'string' ? (payload as any).id : null) ??
    (typeof (payload as any)?.event_id === 'string' ? (payload as any).event_id : null) ??
    (typeof (payload as any)?.notification_id === 'string' ? (payload as any).notification_id : null) ??
    headers['x-github-delivery'] ??
    headers['paddle-signature'] ??
    headers['x-twilio-signature'] ??
    null
  );
}

/** Best-effort extract of a Unix-SECONDS event timestamp for the replay-window
 *  guard on HMAC-only providers. Reads the common conventions:
 *    - Slack `x-slack-request-timestamp` (whole-seconds header)
 *    - a `t=<sec>` segment in a Stripe/Slack-style signature header
 *    - a numeric `created`/`timestamp` field in the payload
 *  Returns null when no parseable timestamp is present (caller then relies on
 *  body-hash dedup instead of the window). Values are coerced to seconds. */
function extractEventTimestampSec(payload: Record<string, unknown>, headers: Record<string, string | undefined>): number | null {
  const slackTs = headers['x-slack-request-timestamp'];
  if (slackTs && /^\d+$/.test(slackTs)) return parseInt(slackTs, 10);
  // `t=<sec>` inside a composite signature header (Stripe `Stripe-Signature`,
  // Slack v0 base string, etc.).
  for (const hv of [headers['stripe-signature'], headers['x-signature'], headers['webhook-signature']]) {
    if (typeof hv === 'string') {
      const m = hv.match(/(?:^|[,\s])t=(\d{9,})/);
      if (m) return parseInt(m[1], 10);
    }
  }
  const p = payload as Record<string, unknown>;
  const candidate = typeof p.created === 'number' ? p.created
    : typeof p.timestamp === 'number' ? p.timestamp
    : null;
  if (candidate === null) return null;
  // Heuristic: a value in the millisecond range (> year ~2001 in ms) → /1000.
  return candidate > 1e12 ? Math.floor(candidate / 1000) : candidate;
}
