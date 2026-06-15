// 🟡 INFRASTRUCTURE LAYER - WS4 Phase 1 trigger engine.
//
// Subscribes to NATS `t.*.events.>` (envelope-shaped events emitted by any WS
// producer per @nomik/platform/events). For each envelope:
//   1. Parse via @nomik/platform/events `safeParseEnvelope` — wire boundary
//      validation. Bad envelopes are dropped + logged, not crashed.
//   2. Acquire an RLS-scoped DB connection bound to envelope.workspaceId so
//      automation_rule reads can't leak across tenants even if the broker is
//      somehow misrouted.
//   3. Match enabled rules whose trigger_event_class === envelope.class.
//   4. Evaluate each rule's `condition` against the raw payload (declarative
//      filter: matchType / payloadEquals / payloadGte — see types.ts).
//   5. For matches, publish the rule's `action` body to
//      `t.<wsId>.automations.<ruleId>.fired` so downstream consumers (Phase 2
//      action brokers, WS8 notifications) can route on rule firings.
//
// Two operating modes:
//
//   Pool mode (production)   — opts.eventsBusPool is provided. For each
//     workspace in the pool, attach a durable JetStream pull consumer on the
//     workspace's own CONNECTOR_EVENTS stream (see webhooks/events-stream.ts).
//     Ack on terminal handle; un-acked messages replay on runner restart OR
//     broker hiccup — full crash recovery. Per-workspace pump; rule firings
//     emit on the same workspace bus (subject stays in the account boundary).
//
//   Legacy mode (dev / tests) — opts.connection is provided OR no pool. Single
//     NatsConnection covers all workspaces under one shared account; core-NATS
//     subscribe; fire-and-forget. No durability, but zero infra dependencies.
//     The test seam path tests still inject a scratch broker connection here.

import { Database, jsPublishWithTrace, withNatsTrace } from '@nomik/platform';
import { safeParseEnvelope } from '@nomik/platform/events';
import type { Logger } from 'winston';
import {
  AckPolicy,
  DeliverPolicy,
  StringCodec,
  type Consumer,
  type ConsumerMessages,
  type JsMsg,
  type NatsConnection,
  type Subscription,
} from 'nats';
import type { AutomationRepository } from './domain/AutomationRepository';
import type { AutomationCondition, AutomationRuleRow } from './types';
import type { EventsBus, EventsBusPool } from './EventsBusPool';
import { EVENTS_STREAM } from './webhooks/events-stream';

const sc = StringCodec();

// Subject pattern the runner listens on. Mirrors @nomik/platform/subjects
// shape (`t.<ws>.<infix>.>`) so a future migration to the events.> infix is
// purely a subject swap; the matcher logic is shape-agnostic.
export const EVENT_SUBJECT_PATTERN = 't.*.events.>';

/** Test seam — match a rule's condition against a payload. Pure function so
 *  the platform test can exercise the matcher without booting NATS. */
export function matchesCondition(condition: AutomationCondition, payload: unknown): boolean {
  // No condition → always matches (any event of the right class fires).
  if (!condition || Object.keys(condition).length === 0) return true;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    // Conditions that reference payload fields can't match a non-object payload;
    // a condition that only sets matchType still applies upstream (we already
    // gated on envelope.type before calling this).
    return condition.matchType !== undefined ? true : false;
  }
  const body = payload as Record<string, unknown>;
  if (condition.payloadEquals) {
    const v = body[condition.payloadEquals.key];
    if (v === undefined) return false;
    if (!condition.payloadEquals.values.some((x: unknown) => x === v)) return false;
  }
  if (condition.payloadGte) {
    const v = body[condition.payloadGte.key];
    if (typeof v !== 'number') return false;
    if (v < condition.payloadGte.threshold) return false;
  }
  return true;
}

export interface AutomationRunnerOptions {
  /** Override the subject the runner subscribes on (defaults to t.*.events.>).
   *  Legacy mode only — pool mode reads from CONNECTOR_EVENTS regardless. */
  subjectPattern?: string;
  /** Pre-built NatsConnection — when provided, the runner does NOT call
   *  connect() itself. Tests inject a connection bound to a scratch broker.
   *  Mutually exclusive with eventsBusPool; if both are set, pool wins. */
  connection?: NatsConnection;
  /** NATS_URL override (when connection isn't provided). */
  natsUrl?: string;
  /** Production wiring — per-workspace bus pool. When set, the runner
   *  switches from legacy core-subscribe to per-workspace durable
   *  JetStream pull consumers on each workspace's CONNECTOR_EVENTS
   *  stream (file-backed; un-acked messages replay on restart). */
  eventsBusPool?: EventsBusPool;
  /** Per-workspace durable consumer name. Tests override to scope a
   *  durable to a single run; production uses the default and the
   *  consumer name is shared across runner restarts (deliberate — gives
   *  exactly the crash-recovery semantics we want). */
  durableConsumerName?: string;
}

// Phase E C7 — shared durable across replicas is INTENTIONAL. JetStream
// load-balances pulls across competing consumers on the same durable
// name; adding `-${HOSTNAME}` would create N duplicate consumers (each
// msg delivered N times) instead of competing ones (each msg delivered
// once). The per-instance `firings()` counter being fractional under
// multi-replica deploys is the trade-off we accept — global state lives
// in consumer.info() (exposed via the C9 /system-health endpoint).
const DEFAULT_DURABLE = 'automation-runner';
const PULL_BATCH = 16;
const PULL_EXPIRES_MS = 5_000;
const MAX_ACK_PENDING = 100;

interface PerWorkspacePump {
  workspaceId: string;
  bus: EventsBus;
  messages: ConsumerMessages | null;
  /** Set when stop() is called; pump loop checks each iteration to exit. */
  cancelled: boolean;
}

export class AutomationRunner {
  // Legacy mode state (single connection, core sub).
  private nc: NatsConnection | null = null;
  private sub: Subscription | null = null;
  private ownsConnection = false;
  // Pool mode state (per-workspace durable JS pull).
  private pumps: PerWorkspacePump[] = [];
  /** Unsubscribe handle from EventsBusPool.onAttach — returned by the
   *  observer registration so stop() removes it cleanly. */
  private detachObserver: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — cancels a reaped
   *  workspace's pump so its pull loop exits instead of retrying a dead conn. */
  private poolDetachUnsub: (() => void) | null = null;
  private running = false;
  /** Emitted as a side-effect of every successful match — tests await this
   *  promise to observe the action publish without polling. */
  private firingsSinceStart = 0;

  constructor(
    private readonly db: Database,
    private readonly automationRepo: AutomationRepository,
    private readonly logger: Logger,
    private readonly opts: AutomationRunnerOptions = {},
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    if (this.opts.eventsBusPool) {
      await this.startPoolMode();
    } else {
      await this.startLegacyMode();
    }
  }

  private async startLegacyMode(): Promise<void> {
    // AUDIT-2 (WORKFLOW-RUNNER-NATS-ISOLATION §13): the unauthenticated
    // self-`connect()` fallback is REMOVED. Under operator-mode NATS an
    // anonymous connect is rejected (Authorization Violation) and the old
    // fallback "continued without it" — a silent no-op that pretends to work.
    // Legacy mode now requires an explicitly INJECTED connection (the test
    // seam); production runs pool mode via eventsBusPool. No pool + no injected
    // connection → don't start (visible warning, not a silent degrade).
    if (!this.opts.connection) {
      this.running = false;
      this.logger.warn?.('automation runner NOT started — no eventsBusPool and no injected connection (legacy unauthenticated connect removed, AUDIT-2)');
      return;
    }
    try {
      this.nc = this.opts.connection;
      this.ownsConnection = false;
      const pattern = this.opts.subjectPattern ?? EVENT_SUBJECT_PATTERN;
      this.sub = this.nc.subscribe(pattern);
      void this.pump();
      this.logger.info?.('automation runner started (legacy mode, injected connection)', { subject: pattern });
    } catch (err: any) {
      this.running = false;
      this.nc = null;
      this.logger.warn?.('automation runner: failed to start on injected connection', {
        error: err?.message,
      });
    }
  }

  private async startPoolMode(): Promise<void> {
    const pool = this.opts.eventsBusPool!;
    const durable = this.opts.durableConsumerName ?? DEFAULT_DURABLE;
    let started = 0;
    for (const [workspaceId, bus] of pool.entries()) {
      if (await this.addPump(workspaceId, bus, durable)) started++;
    }
    // Hot-add: any workspace attached AFTER this point fires the observer
    // and we add its pump on the spot. Unsubscribe in stop() so the runner
    // doesn't leak the closure.
    this.detachObserver = pool.onAttach(async (workspaceId, bus) => {
      if (!this.running) return;
      // Idempotent: if a pump for this workspace already exists (race with
      // start()'s enumeration), skip silently.
      if (this.pumps.some((p) => p.workspaceId === workspaceId)) return;
      await this.addPump(workspaceId, bus, durable);
    });
    // Reap: cancel a detached/self-evicted workspace's pump.
    this.poolDetachUnsub = pool.onDetach((workspaceId) => this.removePump(workspaceId));
    this.logger.info?.('automation runner started (pool mode)', {
      workspaces: started,
      durable,
      hotAddEnabled: true,
    });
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

  /** Attach a single pump. Returns true on success, false on failure (logged).
   *  Shared by startPoolMode + the onAttach observer. */
  private async addPump(workspaceId: string, bus: EventsBus, durable: string): Promise<boolean> {
    try {
      await this.ensureConsumer(bus, durable, workspaceId);
      const consumer = await bus.js.consumers.get(EVENTS_STREAM, durable);
      const pump: PerWorkspacePump = { workspaceId, bus, messages: null, cancelled: false };
      this.pumps.push(pump);
      void this.pullLoop(pump, consumer);
      return true;
    } catch (err: any) {
      this.logger.warn?.('automation runner: failed to attach workspace pump', {
        workspaceId,
        error: err?.message || String(err),
      });
      return false;
    }
  }

  /** Idempotent — tolerates "consumer already exists". The runner uses
   *  AckPolicy.Explicit so un-acked messages survive process restart;
   *  MAX_ACK_PENDING bounds the worker's in-flight set. */
  private async ensureConsumer(bus: EventsBus, durable: string, workspaceId: string): Promise<void> {
    const jsm = await bus.nc.jetstreamManager();
    await jsm.consumers.add(EVENTS_STREAM, {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      max_ack_pending: MAX_ACK_PENDING,
      filter_subject: `t.${workspaceId}.events.>`,
      // SOTA Phase 3 (2026-05-30): explicit bounds. Automations call user-side
      // handlers that may take longer than the 30s NATS default; 60s ack_wait
      // gives a runner the room to finish a normal automation. max_deliver: 6
      // caps poison-loop budget.
      ack_wait: 60 * 1_000_000_000,
      max_deliver: 6,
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
          await this.handleJsMsg(msg, pump.bus);
        }
      } catch (err: any) {
        // Reconnect-friendly: log + small backoff + try again.
        this.logger.warn?.('automation runner: consume cycle errored', {
          workspaceId: pump.workspaceId,
          error: err?.message || String(err),
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async handleJsMsg(msg: JsMsg, bus: EventsBus): Promise<void> {
    // D-OBS-21 — continue the envelope publisher's trace so a rule firing
    // (and downstream automation action publish) joins the originating event
    // as one waterfall, not three disconnected spans.
    await withNatsTrace(msg, 'nats.handle.automation_event', async () => {
      try {
        await this.handle(msg.subject, msg.data, bus);
        msg.ack();
      } catch (err: any) {
        this.logger.error?.('automation runner: handler error (will redeliver)', {
          subject: msg.subject,
          error: err?.message || String(err),
        });
        msg.nak();
      }
    });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    // Legacy mode shutdown.
    if (this.sub) {
      this.sub.unsubscribe();
      this.sub = null;
    }
    if (this.nc && this.ownsConnection) {
      try {
        await this.nc.drain();
      } catch {
        // ignored — drain on a half-closed connection isn't worth crashing
      }
    }
    this.nc = null;
    // Pool mode shutdown — cancel each pump's iterator; pool owns the
    // underlying connections (no drain here). Also unsubscribe from the
    // pool's onAttach observer to release the closure.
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

  /** Diagnostic — how many automations fired since start. Tests poll this to
   *  wait for the consumer to catch up without sleeping. */
  firings(): number {
    return this.firingsSinceStart;
  }

  // ── Internal pump ──────────────────────────────────────────────────────────
  private async pump(): Promise<void> {
    if (!this.sub) return;
    for await (const msg of this.sub) {
      // D-OBS-21 — legacy core-sub mode mirrors the JS handler trace wrap.
      await withNatsTrace(msg, 'nats.handle.automation_event', async () => {
        try {
          await this.handle(msg.subject, msg.data);
        } catch (err: any) {
          this.logger.error?.('automation runner: handler error', { error: err?.message });
        }
      });
    }
  }

  private async handle(subject: string, data: Uint8Array, bus?: EventsBus): Promise<void> {
    let raw: unknown;
    try {
      raw = JSON.parse(sc.decode(data));
    } catch {
      this.logger.warn?.('automation runner: malformed payload (not JSON)', { subject });
      return;
    }
    const parsed = safeParseEnvelope(raw);
    if (!parsed.success) {
      this.logger.warn?.('automation runner: envelope failed validation', { subject });
      return;
    }
    const { envelope, payload } = parsed;

    // Bind the RLS context to the envelope's workspaceId BEFORE reading rules.
    // Even if the broker delivered the message to the wrong subscriber (shouldn't
    // happen under per-account isolation, but defense in depth), the rules read
    // is scoped to the envelope's tenant — no cross-tenant rule can fire.
    let rules: AutomationRuleRow[] = [];
    const client = await this.db.acquireScopedClient({
      workspaceId: envelope.workspaceId,
    });
    try {
      const r = await client.query<{
        id: string;
        workspace_id: string;
        name: string;
        trigger_event_class: AutomationRuleRow['triggerEventClass'];
        condition: AutomationCondition;
        action: AutomationRuleRow['action'];
        gate_class: AutomationRuleRow['gateClass'];
        enabled: boolean;
        created_by_principal_id: string;
        created_at: string;
      }>(
        `SELECT id, workspace_id, name, trigger_event_class, condition,
                action, gate_class, enabled, created_by_principal_id, created_at
           FROM workspace.automation_rule
           WHERE enabled = true AND trigger_event_class = $1`,
        [envelope.class],
      );
      rules = r.rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspace_id,
        name: row.name,
        triggerEventClass: row.trigger_event_class,
        condition: row.condition,
        action: row.action,
        gateClass: row.gate_class,
        enabled: row.enabled,
        createdByPrincipalId: row.created_by_principal_id,
        createdAt: new Date(row.created_at),
      }));
    } finally {
      await this.db.releaseScopedClient(client);
    }

    for (const rule of rules) {
      // matchType is the cheapest filter (string equality on envelope.type);
      // run it first so payload introspection short-circuits.
      if (rule.condition.matchType && rule.condition.matchType !== envelope.type) continue;
      if (!matchesCondition(rule.condition, payload)) continue;
      await this.emitFired(rule, envelope, payload, bus);
    }
  }

  private async emitFired(
    rule: AutomationRuleRow,
    envelope: { type: string; class: string; workspaceId: string; emittedAt: string },
    payload: unknown,
    bus?: EventsBus,
  ): Promise<void> {
    const subject = `t.${envelope.workspaceId}.automations.${rule.id}.fired`;
    const body = {
      ruleId: rule.id,
      ruleName: rule.name,
      gateClass: rule.gateClass,
      trigger: { type: envelope.type, class: envelope.class, emittedAt: envelope.emittedAt },
      // Pass through the rule's declared action — discriminated union of
      // 'emit.event' (opaque body) or 'connector.action' (broker-dispatched).
      // ConnectorActionBroker subscribes to this subject and executes
      // connector.action variants in-process.
      action: rule.action,
      payload,
    };
    const encoded = sc.encode(JSON.stringify(body));
    if (bus?.js) {
      // Pool mode: durable JS publish onto AUTOMATION_FIRINGS so the broker
      // can replay un-acked firings on restart. The stream is ensured by
      // EventsBusPool.attachWorkspace; if it's missing (broker started -js)
      // we fall back to core publish below.
      try {
        await jsPublishWithTrace(bus.js, subject, encoded);
        this.firingsSinceStart += 1;
        return;
      } catch (err: any) {
        this.logger.warn?.('automation runner: js.publish failed; falling back to core', {
          subject,
          error: err?.message || String(err),
        });
      }
    }
    // Legacy / fallback — best-effort core publish (no durability guarantee).
    const publisher = bus?.nc ?? this.nc;
    if (!publisher) return;
    publisher.publish(subject, encoded);
    this.firingsSinceStart += 1;
  }
}
