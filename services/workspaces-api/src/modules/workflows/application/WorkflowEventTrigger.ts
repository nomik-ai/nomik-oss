// 🔵 APPLICATION LAYER — WS-WORKFLOWS P0: event-driven workflow ingress.
//
// Closes the §2.A gap: connector webhooks published `t.<ws>.events.<class>.<kind>`
// but NOTHING routed those events to the workflow runner, so a
// {trigger_kind:'webhook'} workflow never fired. This subscriber is the bridge.
//
// It is an ADDITIVE, parallel consumer of the SAME `t.*.events.>` plane that
// AutomationRunner (the rules engine) reads — a DISTINCT durable consumer name
// means JetStream delivers every event to BOTH independently (no message
// stealing, no coupling, no regression to the rules engine).
//
//   For each inbound event envelope:
//     1. Derive the candidate source identities: the precise `sourceEvent`
//        (raw provider event, e.g. 'stripe.invoice.payment_failed') + the coarse
//        routing `type` (e.g. 'stripe.dunning_or_churn').
//     2. Find active webhook-triggered workflows in the SAME tenant whose
//        declared trigger `source` matches a candidate (RLS-scoped query).
//     3. Evaluate the workflow's declarative `filter` against the payload.
//     4. Fire each match via runner.createAndStartRun with an idempotency key
//        derived from the provider event id (dedups provider retries + NATS
//        redelivery) — at-most-one run per external event per workflow.
//
// Mirrors AutomationRunner's pool-mode lifecycle (per-workspace durable JS pull
// consumer on the shared EVENTS_STREAM, hot-added via EventsBusPool.onAttach,
// un-acked messages replay on restart = crash recovery). Pool mode only: with no
// EventsBusPool (NATS_OPERATOR_SEED unset) it does not start — the HTTP/manual
// workflow surface keeps working.

import { withNatsTrace } from '@nomik/platform';
import { safeParseEnvelope } from '@nomik/platform/events';
import type { Logger } from 'winston';
import {
  AckPolicy,
  DeliverPolicy,
  StringCodec,
  type Consumer,
  type ConsumerMessages,
  type JsMsg,
} from 'nats';
import type { EventsBus, EventsBusPool } from '../../connectors/EventsBusPool';
import { EVENTS_STREAM } from '../../connectors/webhooks/events-stream';
import type { WorkflowRepository } from '../domain/WorkflowRepository';
import type { WorkflowRunner } from '../infrastructure/WorkflowRunner';

const sc = StringCodec();

// Distinct from AutomationRunner's 'automation-runner' durable so BOTH consumers
// receive every event (competing consumers share a durable; separate durables
// fan-out). Shared across replicas is intentional (load-balanced pulls).
const DEFAULT_DURABLE = 'workflow-event-trigger';
const PULL_BATCH = 16;
const PULL_EXPIRES_MS = 5_000;
const MAX_ACK_PENDING = 50;
const ACK_WAIT_NS = 60 * 1_000_000_000; // 60s — room for createAndStartRun + dispatch publish
const MAX_DELIVER = 6; // poison-loop budget

/** Declarative payload predicate — the same shape as TriggerConfig.filter
 *  (types.ts:224) and AutomationRunner's condition. Pure, broker-free. */
export function matchesWorkflowFilter(filter: unknown, payload: unknown): boolean {
  if (!filter || typeof filter !== 'object') return true; // no filter → fire on the event class
  const f = filter as {
    payloadEquals?: { key: string; values: unknown[] };
    payloadGte?: { key: string; threshold: number };
  };
  if (!f.payloadEquals && !f.payloadGte) return true;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const body = payload as Record<string, unknown>;
  if (f.payloadEquals) {
    const v = body[f.payloadEquals.key];
    if (v === undefined) return false;
    if (!f.payloadEquals.values.some((x) => x === v)) return false;
  }
  if (f.payloadGte) {
    const v = body[f.payloadGte.key];
    if (typeof v !== 'number') return false;
    if (v < f.payloadGte.threshold) return false;
  }
  return true;
}

export interface WorkflowEventTriggerOptions {
  eventsBusPool?: EventsBusPool;
  /** Per-workspace durable consumer name. Tests override to scope a durable to a
   *  single run; production uses the default (shared across restarts = the
   *  crash-recovery semantics we want). */
  durableConsumerName?: string;
}

interface PerWorkspacePump {
  workspaceId: string;
  bus: EventsBus;
  messages: ConsumerMessages | null;
  cancelled: boolean;
}

export class WorkflowEventTrigger {
  private pumps: PerWorkspacePump[] = [];
  private detachObserver: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — cancels a reaped
   *  workspace's pump so its pull loop exits instead of retrying a dead conn. */
  private poolDetachUnsub: (() => void) | null = null;
  private running = false;
  private firingsSinceStart = 0;

  constructor(
    private readonly getRunner: () => WorkflowRunner | null,
    private readonly workflowRepo: WorkflowRepository,
    private readonly logger: Logger,
    private readonly opts: WorkflowEventTriggerOptions = {},
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    if (!this.opts.eventsBusPool) {
      this.logger.warn?.('workflow-event-trigger NOT started — no EventsBusPool (NATS_OPERATOR_SEED unset); webhook-triggered workflows will not fire until configured');
      return;
    }
    this.running = true;
    const pool = this.opts.eventsBusPool;
    const durable = this.opts.durableConsumerName ?? DEFAULT_DURABLE;
    let started = 0;
    for (const [workspaceId, bus] of pool.entries()) {
      if (await this.addPump(workspaceId, bus, durable)) started++;
    }
    // Hot-add any workspace attached after enumeration.
    this.detachObserver = pool.onAttach(async (workspaceId, bus) => {
      if (!this.running) return;
      if (this.pumps.some((p) => p.workspaceId === workspaceId)) return;
      await this.addPump(workspaceId, bus, durable);
    });
    // Reap: cancel a detached/self-evicted workspace's pump.
    this.poolDetachUnsub = pool.onDetach((workspaceId) => this.removePump(workspaceId));
    this.logger.info?.('workflow-event-trigger started (pool mode)', { workspaces: started, durable, hotAddEnabled: true });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.detachObserver) {
      this.detachObserver();
      this.detachObserver = null;
    }
    if (this.poolDetachUnsub) {
      this.poolDetachUnsub();
      this.poolDetachUnsub = null;
    }
    for (const pump of this.pumps) {
      pump.cancelled = true;
      if (pump.messages) {
        try { pump.messages.stop(); } catch { /* tolerate */ }
      }
    }
    this.pumps = [];
  }

  /** Reaped-workspace teardown — symmetric to addPump. Cancels the workspace's
   *  pump so its pull loop exits cleanly. No-op when no pump exists. */
  private removePump(workspaceId: string): void {
    const idx = this.pumps.findIndex((p) => p.workspaceId === workspaceId);
    if (idx === -1) return;
    const pump = this.pumps[idx]!;
    pump.cancelled = true;
    if (pump.messages) {
      try { pump.messages.stop(); } catch { /* tolerate already-stopped */ }
    }
    this.pumps.splice(idx, 1);
  }

  /** Diagnostic — workflows fired since start (tests poll without sleeping). */
  firings(): number {
    return this.firingsSinceStart;
  }

  private async addPump(workspaceId: string, bus: EventsBus, durable: string): Promise<boolean> {
    try {
      await this.ensureConsumer(bus, durable, workspaceId);
      const consumer = await bus.js.consumers.get(EVENTS_STREAM, durable);
      const pump: PerWorkspacePump = { workspaceId, bus, messages: null, cancelled: false };
      this.pumps.push(pump);
      void this.pullLoop(pump, consumer);
      return true;
    } catch (err) {
      this.logger.warn?.('workflow-event-trigger: failed to attach workspace pump', {
        workspaceId, error: (err as Error)?.message ?? String(err),
      });
      return false;
    }
  }

  /** Idempotent — tolerates "consumer already exists". Explicit ack so un-acked
   *  messages survive a restart; the filter is scoped to the workspace's own
   *  event subtree so the durable only sees its tenant. */
  private async ensureConsumer(bus: EventsBus, durable: string, workspaceId: string): Promise<void> {
    const jsm = await bus.nc.jetstreamManager();
    await jsm.consumers.add(EVENTS_STREAM, {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      max_ack_pending: MAX_ACK_PENDING,
      filter_subject: `t.${workspaceId}.events.>`,
      ack_wait: ACK_WAIT_NS,
      max_deliver: MAX_DELIVER,
    }).catch(() => undefined);
  }

  private async pullLoop(pump: PerWorkspacePump, consumer: Consumer): Promise<void> {
    while (this.running && !pump.cancelled) {
      try {
        const iter = await consumer.consume({ max_messages: PULL_BATCH, expires: PULL_EXPIRES_MS });
        pump.messages = iter;
        for await (const msg of iter) {
          if (!this.running || pump.cancelled) {
            msg.nak();
            break;
          }
          await this.handleJsMsg(msg, pump.workspaceId);
        }
      } catch (err) {
        this.logger.warn?.('workflow-event-trigger: consume cycle errored', {
          workspaceId: pump.workspaceId, error: (err as Error)?.message ?? String(err),
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async handleJsMsg(msg: JsMsg, workspaceId: string): Promise<void> {
    await withNatsTrace(msg, 'nats.handle.workflow_event_trigger', async () => {
      try {
        await this.handle(msg, workspaceId);
        msg.ack();
      } catch (err) {
        this.logger.error?.('workflow-event-trigger: handler error (will redeliver)', {
          subject: msg.subject, error: (err as Error)?.message ?? String(err),
        });
        msg.nak();
      }
    });
  }

  private async handle(msg: JsMsg, workspaceId: string): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(sc.decode(msg.data));
    } catch {
      this.logger.warn?.('workflow-event-trigger: malformed payload (not JSON)', { subject: msg.subject });
      return;
    }
    const parsed = safeParseEnvelope(raw);
    if (!parsed.success) {
      this.logger.warn?.('workflow-event-trigger: envelope failed validation', { subject: msg.subject });
      return;
    }
    const { envelope, payload } = parsed;
    // Defense-in-depth (matches the dispatch path): the durable's filter_subject
    // already scopes to this tenant + per-account NATS isolation prevents cross-
    // tenant delivery, but cross-check the envelope's workspaceId against the pump's
    // and drop a mismatch rather than acting on a forged/misrouted envelope.
    if (envelope.workspaceId !== workspaceId) {
      this.logger.warn?.('workflow-event-trigger: envelope workspaceId mismatch — dropping', {
        pumpWorkspaceId: workspaceId, envelopeWorkspaceId: envelope.workspaceId, subject: msg.subject,
      });
      return;
    }
    const ws = envelope.workspaceId;

    // Candidate identities — precise sourceEvent first (e.g.
    // 'stripe.invoice.payment_failed'), coarse type as fallback
    // (e.g. 'stripe.dunning_or_churn'). A workflow may declare either.
    const candidates = [envelope.sourceEvent, envelope.type].filter(
      (s): s is string => typeof s === 'string' && s.length > 0,
    );
    const matches = await this.workflowRepo.findWebhookWorkflowsForSource(ws, candidates);
    if (matches.length === 0) return;

    const runner = this.getRunner();
    if (!runner) {
      // Runner not up yet — nak so the event redelivers once it is.
      throw new Error('workflow runner not available');
    }

    // Provider event id (e.g. Stripe 'evt_...') dedups the provider's own retries
    // AND NATS redelivery; the JS stream sequence is the stable fallback.
    const providerEventId =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>).id
        : undefined;
    const deliveryId =
      typeof providerEventId === 'string' || typeof providerEventId === 'number'
        ? String(providerEventId)
        : `seq:${msg.info.streamSequence}`;

    const source = envelope.sourceEvent ?? envelope.type;
    for (const m of matches) {
      if (!matchesWorkflowFilter(m.filter, payload)) continue;
      try {
        await runner.createAndStartRun({
          workspaceId: ws,
          workflowId: m.workflowId,
          // The event body is the run's inputs (top-level keys addressable as
          // ${inputs.*}); the full envelope rides as triggerPayload for audit.
          // Precise event-field→named-input mapping is a builder/P1 concern.
          inputs: payload && typeof payload === 'object' && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : {},
          triggerSource: `webhook:${source}`,
          triggerPayload: envelope,
          // Per-workflow idem scope so two workflows on the same event don't collide.
          idemKey: `evt:${deliveryId}:${m.workflowId}`,
        });
        this.firingsSinceStart += 1;
      } catch (err) {
        // One workflow failing to dispatch must not block the others or the ack.
        this.logger.warn?.('workflow-event-trigger: dispatch failed', {
          workspaceId: ws, workflowId: m.workflowId, error: (err as Error)?.message ?? String(err),
        });
      }
    }
  }
}
