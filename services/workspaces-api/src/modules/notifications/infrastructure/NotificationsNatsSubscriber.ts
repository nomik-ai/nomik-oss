// 🟡 INFRASTRUCTURE LAYER - WS8 NATS subscriber (the consumer side of spec §24).
//
// Subscribes to the subjects every producer of an inbox-eligible event publishes
// on (`<type>.<workspaceId>` per @nomik/platform/events.subjectFor):
//
//   gate.>          — approval gate emits gate.needs_approval.<ws>  (future producer)
//   cost.cap.>      — WS3 cap evaluator emits cost.cap.{soft,hard}.<ws>  (LIVE — CostConsumer)
//   mention.>       — chat path emits mention.received.<ws>  (future producer)
//   blocker.>       — agent runtime emits blocker.raised.<ws>  (future producer)
//   channel.member_added.>  — runtime-api ChannelService emits when an AGENT opens a
//                             channel and seeds the workspace's humans  (LIVE — createGroup)
//   notification.agent_online.>  — runtime-api gateway emits when an agent's
//                                  first heartbeat lands  (LIVE — gateway)
//
// Every incoming message goes through `safeParseEnvelope` (envelope-only — a new
// event type can ship producer-first without a coordinated subscriber update),
// then `module.ingestEvent(envelope, eventRef, payload)`. The module's classifier
// drops `class=routine` + `needs_judgment=false`; the repo dedupes on
// (workspace_id, user_id, event_ref).
//
// WORKFLOW-RUNNER-NATS-ISOLATION (AUDIT-1, fixed): under account-per-tenant
// (WS-ISO PR4 P3) these subjects are published INSIDE each workspace's own NATS
// account (cost.cap.<ws> by CostConsumer on the workspace account connection;
// notification.agent_online.<ws> by the gateway on ws.connection()), so a single
// global connection can't see them — and an unauthenticated connect is rejected
// outright. This subscriber therefore runs POOL-MODE FAN-IN: one set of
// subscriptions per workspace on that workspace's EventsBusPool connection,
// mirroring AutomationRunner. Dev-safe: no pool (NATS_OPERATOR_SEED unset) →
// logs disabled + the HTTP inbox/digest surfaces keep working.

import { createHash } from 'node:crypto';
import { StringCodec } from 'nats';
import type { Subscription } from 'nats';
import type { Logger } from 'winston';
import { withNatsTrace } from '@nomik/platform';
import { safeParseEnvelope } from '@nomik/platform/events';
import type { EventsBus, EventsBusPool } from '../../connectors/EventsBusPool';
import type { NotificationsModule } from '../application/NotificationsModule';

const SUBSCRIBED_SUBJECTS = ['gate.>', 'cost.cap.>', 'mention.>', 'money.>', 'hire.>', 'channel.member_added.>', 'notification.agent_online.>'] as const;
const SC = StringCodec();

export class NotificationsNatsSubscriber {
  private pool?: EventsBusPool;
  private running = false;
  /** Unsubscribe handle from EventsBusPool.onAttach — released in stop(). */
  private detachObserver: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — released in stop(). */
  private reapObserver: (() => void) | null = null;
  /** Per-workspace subscription sets, so stop() can clean each one. */
  private readonly subsByWorkspace = new Map<string, Subscription[]>();

  constructor(
    private readonly mod: NotificationsModule,
    private readonly logger: Logger,
  ) {}

  /** Pool-mode fan-in (AUDIT-1). Registers the hot-add observer first, then
   *  enumerates already-attached workspaces; the subsByWorkspace guard dedupes
   *  the overlap. The notification subjects live inside each workspace account,
   *  so we subscribe them on that account's connection. */
  async start(opts: { eventsBusPool?: EventsBusPool } = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    if (!opts.eventsBusPool) {
      this.logger.warn?.('notifications-subscriber: disabled — no EventsBusPool (NATS_OPERATOR_SEED unset); in-app gate/cost-cap/mention/blocker notifications will not be delivered until configured');
      return;
    }
    this.pool = opts.eventsBusPool;
    this.detachObserver = this.pool.onAttach((workspaceId, bus) => {
      if (!this.running) return;
      if (this.subsByWorkspace.has(workspaceId)) return;
      this.attachWorkspace(workspaceId, bus);
    });
    // Symmetric teardown (DEEP-AUDIT-2026-06-15 §1.2). Without this, a reaped workspace's
    // subs leak AND the `subsByWorkspace.has(...)` guard above turns the eventual re-attach
    // into a no-op — silently stopping in-app notifications FOREVER for any reaped-then-
    // reopened workspace. Every other per-workspace consumer (AutomationRunner,
    // StuckAgentReviver, ConnectorActionBroker, WorkflowRunner) registers this; we'd missed it.
    this.reapObserver = this.pool.onDetach((workspaceId) => this.detachWorkspace(workspaceId));
    for (const [workspaceId, bus] of this.pool.entries()) {
      if (this.subsByWorkspace.has(workspaceId)) continue;
      this.attachWorkspace(workspaceId, bus);
    }
    this.logger.info?.('notifications-subscriber: listening (pool mode)', {
      subjects: [...SUBSCRIBED_SUBJECTS],
      workspaces: this.subsByWorkspace.size,
    });
  }

  /** Subscribe the notification subjects on one workspace's account connection.
   *  Core (non-JS) subscriptions — these are fire-and-forget signal events; the
   *  PG inbox + dedupe is the durable record, not the broker. */
  private attachWorkspace(workspaceId: string, bus: EventsBus): void {
    const subs: Subscription[] = [];
    for (const subject of SUBSCRIBED_SUBJECTS) {
      const sub = bus.nc.subscribe(subject);
      subs.push(sub);
      void this.consume(subject, sub);
    }
    this.subsByWorkspace.set(workspaceId, subs);
  }

  /** Drop a reaped workspace's subscriptions + map entry so dead consume loops don't
   *  accumulate and a later re-attach re-subscribes instead of being no-op'd by the
   *  subsByWorkspace guard. Idempotent (no entry → no-op), so it's safe from onDetach. */
  private detachWorkspace(workspaceId: string): void {
    const subs = this.subsByWorkspace.get(workspaceId);
    if (!subs) return;
    this.subsByWorkspace.delete(workspaceId);
    for (const sub of subs) { try { sub.unsubscribe(); } catch { /* tolerate */ } }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.detachObserver) {
      this.detachObserver();
      this.detachObserver = null;
    }
    if (this.reapObserver) {
      this.reapObserver();
      this.reapObserver = null;
    }
    for (const subs of this.subsByWorkspace.values()) {
      for (const sub of subs) { try { sub.unsubscribe(); } catch { /* tolerate */ } }
    }
    this.subsByWorkspace.clear();
    // Connections belong to the EventsBusPool — it drains them on its own stop().
  }

  private async consume(subject: string, sub: Subscription): Promise<void> {
    for await (const msg of sub) {
      // D-OBS-21 — continue the producer's trace (cost cap, gate, mention,
      // agent_online) so notification ingest joins the originating event span.
      await withNatsTrace(msg, `nats.handle.notification.${subject.split('.')[0]}`, async () => {
        let raw: unknown;
        let body: string;
        try {
          body = SC.decode(msg.data);
          raw = JSON.parse(body);
        } catch {
          this.logger.warn?.('notifications-subscriber: non-JSON payload skipped', {
            subject: msg.subject,
          });
          return;
        }
        const parsed = safeParseEnvelope(raw);
        if (!parsed.success) {
          this.logger.warn?.('notifications-subscriber: envelope rejected at trust boundary', {
            subject: msg.subject,
            issues: parsed.error.issues.slice(0, 3).map((i) => ({ path: i.path.join('.'), message: i.message })),
          });
          return;
        }
        const { envelope, payload } = parsed;
        // eventRef derivation: prefer the producer's own eventId (channel.member_added/
        // mention/hire/cost.recorded carry one — the dedup contract; cost-cap + money
        // events do NOT, and fall through). FALLBACK is a CONTENT HASH of the
        // raw body, NOT `msg.sid`: sid is the SUBSCRIPTION id (constant for every message
        // on the subscription), so a sid-based key collapsed EVERY money.spent for a
        // workspace into one inbox row (ON CONFLICT swallowed payments 2..N — the worst
        // class to lose). Hashing the bytes dedups only true redeliveries of an identical
        // message; two distinct events (different emittedAt/amount) hash differently and
        // both land.
        const eventRef =
          (typeof payload === 'object' && payload && 'eventId' in payload
            ? String((payload as { eventId: unknown }).eventId)
            : null) ?? `${envelope.type}:${createHash('sha256').update(body).digest('hex').slice(0, 32)}`;

        try {
          await this.mod.ingestEvent(envelope, eventRef, payload);
        } catch (e) {
          this.logger.error?.('notifications-subscriber: ingest failed', {
            subject: msg.subject,
            eventRef,
            error: e instanceof Error ? e.message : e,
          });
        }
      });
    }
    this.logger.debug?.('notifications-subscriber: subject loop ended', { subject });
  }
}
