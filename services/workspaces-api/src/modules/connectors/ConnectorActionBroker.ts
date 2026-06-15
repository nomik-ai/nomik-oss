// 🟡 INFRASTRUCTURE — Tier 1.1 + Phase E: per-workspace firings consumer.
//
// Subscribes (durable JS pull) to `t.<wsId>.automations.*.fired` on each
// workspace's own NATS account bus. For every firing envelope:
//   1. Parse the envelope shape AutomationRunner.emitFired publishes.
//   2. Switch on `action.type`:
//        'connector.action'  → resolve binding (explicit id or firstActive of
//                              kind), call dispatchConnectorAction, write
//                              workspace.automation_execution row, ack.
//        'emit.event'        → no execution (the publish was the action);
//                              write a 'success' execution row for visibility, ack.
//        'widget.render'     → publish `blocks` as a system-author ChannelMessage
//                              on the gateway's channel subject/stream
//                              `t.<wsId>.agents.channel.<channel_id>` (AGENT_CHANNELS)
//                              so the widget lands in the chat feed (the old
//                              D-PE-9 subject had no stream + no subscriber).
//        'mention.agent'     → Phase E C4: write a task to the workspace's
//                              `AGENT_TASKS` KV (owner=agent_id, body=text)
//                              + publish `t.<wsId>.agents.board.task.updated`
//                              so the agent worker's KV watcher wakes.
//        'send.notification' → Phase E C10: synthesize an EventEnvelope and
//                              call `notifications.ingestEvent` — WS8 owns
//                              the dial / quiet-hours / per-channel transport.
//                              No-ops with outcome=external-error when the
//                              module isn't wired (dev/test mode).
//        unknown             → write outcome='unsupported-action-type', ack.
//   3. On dispatcher / programmer error: nak so JS replays on next pull.
//
// Pool-mode only (pool is required for per-workspace account isolation).
// When ConnectorsModule was constructed without a pool the broker stays null
// and rule firings are pub-only just as they were before Tier 1.1.
//
// Durability: AUTOMATION_FIRINGS stream is ensured per account at attach
// time (webhooks/automations-stream.ts). Broker uses AckPolicy.Explicit so
// un-acked firings replay on broker restart — exactly-once at the dispatcher
// boundary modulo connector-handler side-effects (which we don't dedupe;
// connectors are expected to be idempotent or the rule is misconfigured).

import { Database, channelSubject, jsPublishWithTrace, currentTraceHeaders, withNatsTrace, trySignInboxAuthority } from '@nomik/platform';
import { headers as natsHeaders } from 'nats';
import type { EventEnvelope } from '@nomik/platform/events';
import type { Logger } from 'winston';
import { randomUUID } from 'node:crypto';
import {
  AckPolicy,
  DeliverPolicy,
  StringCodec,
  type Consumer,
  type ConsumerMessages,
  type JsMsg,
} from 'nats';
import type { EventsBus, EventsBusPool } from './EventsBusPool';
import type { AutomationAction } from './types';
import { AutomationActionSchema } from './types';
import { runWithEgressWorkspace } from './provider-cloud/egressContext';
import {
  dispatchConnectorAction,
  type DispatchErrorCode,
} from './actionDispatcher';
import { ConnectionResolver } from './ConnectionResolver';
import { AUTOMATIONS_STREAM } from './webhooks/automations-stream';
import { getConnector } from './registry';
import { resolveRiskCategory } from './risk';

/** Duck-typed shape of NotificationsModule.ingestEvent — avoids a hard
 *  module-import cycle (notifications module imports connectors types for
 *  the EVENT_CLASSES enum). Wire from server.ts via the broker's
 *  `notifications` option. Phase E C10. */
export interface NotificationsIngester {
  ingestEvent(
    event: EventEnvelope,
    eventRef: string,
    payload?: unknown,
  ): Promise<unknown>;
}

const sc = StringCodec();

const DEFAULT_DURABLE = 'connector-action-broker';
const PULL_BATCH = 16;
const PULL_EXPIRES_MS = 5_000;
const MAX_ACK_PENDING = 100;

/** Outcome strings written to workspace.automation_execution. Mirrors the
 *  CHECK constraint in migration 114 verbatim. Extending this set requires
 *  a new migration (DROP + recreate the CHECK). */
export type ExecutionOutcome =
  | 'success'
  | DispatchErrorCode
  | 'unsupported-action-type'
  | 'no-active-binding';

export interface ConnectorActionBrokerOptions {
  /** Durable consumer name. Tests override per-run for isolation; production
   *  uses the default and consumer name is shared across broker restarts so
   *  un-acked firings replay. */
  durableConsumerName?: string;
  /** WS8 notifications module — Phase E C10. The `send.notification` handler
   *  routes through this. Absent in tests + dev → handler writes
   *  outcome='external-error'; production server.ts always wires it. */
  notifications?: NotificationsIngester;
}

interface PerWorkspacePump {
  workspaceId: string;
  bus: EventsBus;
  messages: ConsumerMessages | null;
  cancelled: boolean;
}

export class ConnectorActionBroker {
  private pumps: PerWorkspacePump[] = [];
  private running = false;
  /** Unsubscribe handle from EventsBusPool.onAttach — released in stop(). */
  private detachObserver: (() => void) | null = null;
  /** Unsubscribe handle from EventsBusPool.onDetach — released in stop(). When a
   *  workspace's connection is reaped, this cancels its pump so the pull loop
   *  exits instead of spinning forever on a dead conn. */
  private poolDetachUnsub: (() => void) | null = null;
  /** Per-broker monotonic counter — tests poll this to wait for the
   *  consumer to catch up without sleeping. */
  private executionsSinceStart = 0;

  constructor(
    private readonly db: Database,
    private readonly pool: EventsBusPool,
    private readonly logger: Logger,
    private readonly opts: ConnectorActionBrokerOptions = {},
  ) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const durable = this.opts.durableConsumerName ?? DEFAULT_DURABLE;
    let started = 0;
    for (const [workspaceId, bus] of this.pool.entries()) {
      if (await this.addPump(workspaceId, bus, durable)) started++;
    }
    // Hot-add: subscribe to pool attach events so workspaces created after
    // boot pick up a pump immediately. Unsubscribe in stop().
    this.detachObserver = this.pool.onAttach(async (workspaceId, bus) => {
      if (!this.running) return;
      if (this.pumps.some((p) => p.workspaceId === workspaceId)) return;
      await this.addPump(workspaceId, bus, durable);
    });
    // Reap: a detached/self-evicted workspace must cancel its pump, else the
    // pull loop retries CONNECTION_CLOSED every 500ms forever.
    this.poolDetachUnsub = this.pool.onDetach((workspaceId) => this.removePump(workspaceId));
    this.logger.info?.('connector-action broker started', {
      workspaces: started,
      durable,
      hotAddEnabled: true,
    });
  }

  /** Reaped-workspace teardown — symmetric to addPump. Cancels the workspace's
   *  pump so its pull loop exits cleanly. No-op when no pump exists (never
   *  attached, or already reaped) so it's safe to call from onDetach. */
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
   *  Shared by start() + the onAttach observer. */
  private async addPump(workspaceId: string, bus: EventsBus, durable: string): Promise<boolean> {
    try {
      await this.ensureConsumer(bus, durable, workspaceId);
      const consumer = await bus.js.consumers.get(AUTOMATIONS_STREAM, durable);
      const pump: PerWorkspacePump = { workspaceId, bus, messages: null, cancelled: false };
      this.pumps.push(pump);
      void this.pullLoop(pump, consumer);
      return true;
    } catch (err: any) {
      this.logger.warn?.('connector-action broker: failed to attach workspace pump', {
        workspaceId,
        error: err?.message || String(err),
      });
      return false;
    }
  }

  /** Idempotent — tolerates "consumer already exists". AckPolicy.Explicit
   *  + MAX_ACK_PENDING gives crash recovery with bounded in-flight. */
  private async ensureConsumer(bus: EventsBus, durable: string, workspaceId: string): Promise<void> {
    const jsm = await bus.nc.jetstreamManager();
    await jsm.consumers.add(AUTOMATIONS_STREAM, {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      max_ack_pending: MAX_ACK_PENDING,
      // Only match firings — `*` captures the ruleId segment.
      filter_subject: `t.${workspaceId}.automations.*.fired`,
      // SOTA Phase 3 (2026-05-30): connector dispatch runs external HTTP
      // (provider APIs). 30s NATS default is too tight; 120s ack_wait
      // matches the upstream connector adapter timeout. max_deliver: 5
      // caps poison-loop budget for malformed firings.
      ack_wait: 120 * 1_000_000_000,
      max_deliver: 5,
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
      } catch (err: any) {
        this.logger.warn?.('connector-action broker: consume cycle errored', {
          workspaceId: pump.workspaceId,
          error: err?.message || String(err),
        });
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  private async handleJsMsg(msg: JsMsg, workspaceId: string): Promise<void> {
    // D-OBS-21 — continue the automation-firing publisher's trace so the
    // connector action / widget / notification side-effect joins it as one
    // waterfall (helps debug "why did this rule fire that connector").
    await withNatsTrace(msg, 'nats.handle.automation_fired', async () => {
      try {
        await this.handleFiring(msg.subject, msg.data, workspaceId);
        msg.ack();
      } catch (err: any) {
        this.logger.error?.('connector-action broker: handler error (will redeliver)', {
          subject: msg.subject,
          error: err?.message || String(err),
        });
        msg.nak();
      }
    });
  }

  /** Parse + dispatch one firing envelope. Pure: doesn't ack — caller does. */
  async handleFiring(subject: string, data: Uint8Array, workspaceId: string): Promise<void> {
    // 1) Parse the envelope shape AutomationRunner.emitFired publishes:
    //    { ruleId, ruleName, gateClass, trigger, action, payload }
    let raw: unknown;
    try {
      raw = JSON.parse(sc.decode(data));
    } catch {
      this.logger.warn?.('connector-action broker: malformed envelope (not JSON)', { subject });
      return;
    }
    if (!raw || typeof raw !== 'object') return;
    const env = raw as {
      ruleId?: unknown;
      action?: unknown;
    };
    if (typeof env.ruleId !== 'string') {
      this.logger.warn?.('connector-action broker: envelope missing ruleId', { subject });
      return;
    }
    const ruleId = env.ruleId;

    // 2) Re-validate the action against AutomationActionSchema (defence in
    //    depth — the runner already validated on insert, but the wire is
    //    untrusted and we'd rather refuse a malformed firing than crash).
    const parsedAction = AutomationActionSchema.safeParse(env.action);
    if (!parsedAction.success) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'unknown',
        outcome: 'unsupported-action-type',
        durationMs: 0,
        errorMessage: `action failed schema validation: ${parsedAction.error.message}`,
      });
      return;
    }
    const action: AutomationAction = parsedAction.data;

    // 3) Switch on action.type. Each Phase E variant handles itself + writes
    //    an execution row; connector.action falls through to the existing
    //    binding-resolve + dispatch path below.
    if (action.type === 'emit.event') {
      // No-op execution: the publish was the action. Still write an
      // execution row so the operator can see the firing in the timeline.
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'emit.event',
        outcome: 'success',
        durationMs: 0,
      });
      return;
    }

    if (action.type === 'widget.render') {
      await this.handleWidgetRender(workspaceId, ruleId, action);
      return;
    }

    if (action.type === 'mention.agent') {
      await this.handleMentionAgent(workspaceId, ruleId, action);
      return;
    }

    if (action.type === 'send.notification') {
      await this.handleSendNotification(workspaceId, ruleId, action, raw);
      return;
    }

    if (action.type !== 'connector.action') {
      // The discriminated union forbids this in TS; defensive guard for
      // wire-shape evolution.
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'unknown',
        outcome: 'unsupported-action-type',
        durationMs: 0,
        errorMessage: `action.type=${(action as { type: string }).type} not handled by broker`,
      });
      return;
    }

    // 4) connector.action — resolve binding, dispatch.
    await this.db.runInWorkspace({ workspaceId }, async () => {
      // Autonomous (rule fired, no human waker) ⇒ actingPrincipalId = null ⇒
      // resolveByKind returns a WORKSPACE-shared binding only, never a member's
      // personal one (CONNECTOR-PRINCIPAL-BINDING §10 / D-CPB-19, the B5 fix).
      const bindingId = action.bindingId
        ?? (await new ConnectionResolver(this.db).resolveByKind(workspaceId, action.kind, null)
              .then((o) => (o.ok ? o.binding.id : null)));
      if (!bindingId) {
        await this.writeExecution(workspaceId, {
          ruleId,
          bindingId: null,
          kind: action.kind,
          actionName: action.actionName,
          outcome: 'no-active-binding',
          durationMs: 0,
          errorMessage: `no active binding of kind=${action.kind} in workspace`,
        });
        this.executionsSinceStart += 1;
        return;
      }
      // SECURITY (ACTION-APPROVAL-GATE): the broker dispatches WITHOUT a gate on
      // the premise "rule-authored = pre-approved". But rule authoring is only a
      // member+humanOnly act, so a member could author a rule that moves money /
      // performs a destructive op and have it fire ungated, with no human on the
      // loop (the broker is an autonomous NATS consumer — no approval surface).
      // Refuse money/destructive connector actions here: the highest-risk
      // categories are NEVER pre-approved by mere rule authorship. The operator
      // must route them through the gated HTTP/approval path instead. Reads +
      // free/outbound/data actions still pass (resolveRiskCategory returns those
      // as null/non-money so this guard is a no-op for them).
      const refusal = this.classifyDestructiveRefusal(action.kind, action.actionName, action.input);
      if (refusal) {
        await this.writeExecution(workspaceId, {
          ruleId,
          bindingId,
          kind: action.kind,
          actionName: action.actionName,
          // 'gate-denied' isn't in the automation_execution CHECK set (mig 114);
          // 'unsupported-action-type' is the closest honest in-set outcome — this
          // action category is not supported on the ungated rule path.
          outcome: 'unsupported-action-type',
          durationMs: 0,
          errorMessage: refusal,
        });
        this.executionsSinceStart += 1;
        return;
      }
      // Look up the principal that owns the rule for the handler ctx.
      // Falls back to a synthetic principal id when not resolvable; the
      // handler is principal-aware only for audit purposes today.
      const principalId = await this.resolveRulePrincipal(workspaceId, ruleId);
      // Bind the egress ALS so an automation-triggered action in a real-connector
      // workspace (PROVIDER_CLOUD_REAL_WORKSPACES) hits the real provider too — the
      // HTTP path gets this via bindEgressContext; the broker has no HTTP middleware.
      const result = await runWithEgressWorkspace(workspaceId, () =>
        dispatchConnectorAction(
          { db: this.db, logger: this.logger },
          {
            workspaceId,
            bindingId,
            actionName: action.actionName,
            input: action.input,
            principalId,
          },
        ),
      );
      if (result.ok) {
        await this.writeExecution(workspaceId, {
          ruleId,
          bindingId,
          kind: result.kind,
          actionName: action.actionName,
          outcome: 'success',
          durationMs: result.durationMs,
        });
        this.executionsSinceStart += 1;
      } else {
        await this.writeExecution(workspaceId, {
          ruleId,
          bindingId,
          kind: result.kind ?? action.kind,
          actionName: action.actionName,
          outcome: result.code,
          durationMs: result.durationMs,
          errorMessage: result.message,
        });
        this.executionsSinceStart += 1;
      }
    });
  }

  /** Phase E C3 — widget.render: publish a ChannelMessage on the gateway's
   *  own subject `t.<ws>.agents.channel.<id>` (AGENT_CHANNELS stream) so
   *  the existing AgentChannelWebSocketService forwards it to every open
   *  workspace-web ChannelView. The original D-PE-9 plan used a separate
   *  subject `t.<ws>.channels.<id>.messages` (core NATS, no stream, no
   *  subscriber) — unified onto the gateway by `3a5bcbd` so connector
   *  cards, automation results, agent messages, and human posts all flow
   *  through one stream + one <BlockKitRenderer /> path
   *  (AGENT-NATS-PROTOCOL §11.1). The body shape mirrors what
   *  AgentMessagingAppService.postToChannel produces so the existing
   *  forwarder + renderer treat it as just-another-message. */
  private async handleWidgetRender(
    workspaceId: string,
    ruleId: string,
    action: Extract<AutomationAction, { type: 'widget.render' }>,
  ): Promise<void> {
    const start = Date.now();
    const bus = await this.pool.getBus(workspaceId);
    if (!bus?.nc) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'widget.render',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: 'workspace bus unavailable; widget.render dropped',
      });
      this.executionsSinceStart += 1;
      return;
    }
    try {
      // Publish the widget as a ChannelMessage on the gateway's OWN channel
      // subject/stream (t.<ws>.agents.channel.<id> → AGENT_CHANNELS), the same
      // stream the chat feed backfills from on load and read_channel reads. The
      // prior D-PE-9 subject `t.<ws>.channels.<id>.messages` was core-NATS, bound
      // to no stream, and had NO subscriber — so every connector/automation
      // widget went into the void. Unifying on the gateway subject puts connector
      // cards, automation results, agent messages, and human posts through one
      // stream + one <BlockKitRenderer /> path (AGENT-NATS-PROTOCOL §11.1).
      const message = {
        id: randomUUID(),
        channelId: action.channel_id,
        from: 'system.automation',
        fromAlias: 'Automation',
        // MENTIONS-PROTOCOL D-MEN-10 — automation widgets carry no mentions; the wire reader
        // (runtime-api `coerceMentions`) accepts the empty array as `AgentRef[]` verbatim.
        mentions: [],
        content: widgetFallbackText(action.blocks),
        timestamp: new Date().toISOString(),
        widget: { schema: 'nomik.widget.v1', source: { connector: 'automation', ref: ruleId }, blocks: action.blocks },
      };
      await jsPublishWithTrace(
        bus.js,
        channelSubject(workspaceId, action.channel_id),
        sc.encode(JSON.stringify(message)),
      );
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'widget.render',
        outcome: 'success',
        durationMs: Date.now() - start,
      });
      this.executionsSinceStart += 1;
    } catch (err: any) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'widget.render',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: err?.message || String(err),
      });
      this.executionsSinceStart += 1;
    }
  }

  /** Phase E C4 — mention.agent: write a task to the workspace's
   *  `AGENT_TASKS` KV (Task shape mirrors runtime-api/domain/messaging/
   *  Board.ts:Task) + publish the board-task-updated subject so the
   *  agent's worker KV watcher wakes. KV is per-workspace-account; we
   *  use the workspace's own bus to write. */
  private async handleMentionAgent(
    workspaceId: string,
    ruleId: string,
    action: Extract<AutomationAction, { type: 'mention.agent' }>,
  ): Promise<void> {
    const start = Date.now();
    const bus = await this.pool.getBus(workspaceId);
    if (!bus?.nc) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'mention.agent',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: 'workspace bus unavailable; mention.agent dropped',
      });
      this.executionsSinceStart += 1;
      return;
    }
    // Verify the agent exists in the workspace before writing — operator
    // misconfiguration (typo in agent_id) should not produce a phantom
    // task. Agents live in the `agent` schema (D-WS7 §4) and carry the
    // workspace_id explicitly; `status != 'archived'` filters out soft-
    // archived agents (D49) so mentions to a deleted agent fall through
    // as invalid-action-input rather than waking a tombstone.
    let agentExists = false;
    try {
      const r = await this.db.query<{ id: string }>(
        `SELECT id FROM agent.agents
          WHERE id = $1 AND workspace_id = $2 AND status != 'archived'`,
        [action.agent_id, workspaceId],
      );
      agentExists = (r.rows.length > 0);
    } catch {
      // Schema drift (agent schema missing locally?) — treat as not-found
      // rather than crash. The execution row outcome will surface why.
      agentExists = false;
    }
    if (!agentExists) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'mention.agent',
        outcome: 'invalid-action-input',
        durationMs: Date.now() - start,
        errorMessage: `agent_id=${action.agent_id} not found in workspace`,
      });
      this.executionsSinceStart += 1;
      return;
    }
    try {
      const taskId = `t-${randomUUID()}`;
      const task = {
        id: taskId,
        owner: action.agent_id,
        title: `Automation mention (rule ${ruleId})`,
        description: action.text,
        workflowRunId: null,
        workflowStepId: null,
        createdAt: new Date().toISOString(),
        status: 'open',
      };
      const kv = await bus.js.views.kv('AGENT_TASKS', { history: 1 });
      await kv.create(taskId, sc.encode(JSON.stringify(task)));
      // Notify watchers — the agent worker subscribes to this subject and
      // re-pulls the KV on every published nudge.
      bus.nc.publish(
        `t.${workspaceId}.agents.board.task.updated`,
        sc.encode(JSON.stringify({ taskId, owner: action.agent_id, op: 'create' })),
        { headers: currentTraceHeaders(natsHeaders()) },
      );
      // Q7 / Gap 11 (AGENT-NATS-PROTOCOL §11.4) — trigger→agent ingress as a system.<kind> inbox
      // message, alongside the board task. The board entry is for tracking/claim (persistent); the
      // inbox message is for IMMEDIATE notification (wakes the agent if dormant via D-NLD-1's
      // wakeAuthorized + worker dispatch). Per-kind sender (system.github / .slack / …) is the
      // spec's normative form but the firing envelope doesn't carry the connector kind to us
      // today; using `system.automation` (existing synthetic sender, already widget.render path)
      // preserves the rate-exempt + transcript template treatment in the worker (agent-worker.ts
      // :627/:679). Per-kind upgrade is a fast-follow once the firing envelope grows triggerKind.
      try {
        const inboxMsg = {
          id: randomUUID(),
          from: 'system.automation',
          to: action.agent_id,
          threadId: ['system.automation', action.agent_id].sort().join('.'),
          content: action.text,
          timestamp: new Date().toISOString(),
          wakeAuthorized: true, // D-NLD-1 — rate-exempt + wakes a self-rested agent
          systemError: false,
          // SECURITY (inbox-authority) — `from: system.automation` + `wakeAuthorized` is privileged
          // (rate-exempt + wakes the target). Bind {from, to, wakeAuthorized} so a forged automation
          // wake from a prompt-injected peer is stripped to untrusted prose (no wake, no admin turn).
          // Best-effort sign: no key ⇒ unsigned ⇒ worker fail-closes to no-privilege (delivery OK).
          ...((sig) => sig ? { authoritySig: sig } : {})(trySignInboxAuthority('workspaces-api', {
            workspaceId, from: 'system.automation', to: action.agent_id, wakeAuthorized: true,
          })),
        };
        await jsPublishWithTrace(
          bus.js,
          `t.${workspaceId}.agents.inbox.${action.agent_id}`,
          sc.encode(JSON.stringify(inboxMsg)),
        );
      } catch { /* inbox publish is best-effort; board task is the durable record */ }
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'mention.agent',
        outcome: 'success',
        durationMs: Date.now() - start,
      });
      this.executionsSinceStart += 1;
    } catch (err: any) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'mention.agent',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: err?.message || String(err),
      });
      this.executionsSinceStart += 1;
    }
  }

  /** Phase E C10 — send.notification: synthesize a canonical
   *  @nomik/platform/events EventEnvelope and route through WS8's
   *  ingestEvent funnel. WS8 owns transport / quiet-hours / dial tuning.
   *  No-ops with outcome=external-error when the notifications module
   *  isn't wired (dev/test contexts). */
  private async handleSendNotification(
    workspaceId: string,
    ruleId: string,
    action: Extract<AutomationAction, { type: 'send.notification' }>,
    envelope: unknown,
  ): Promise<void> {
    const start = Date.now();
    const notifications = this.opts.notifications;
    if (!notifications) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'send.notification',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: 'notifications module not wired into broker (dev mode)',
      });
      this.executionsSinceStart += 1;
      return;
    }
    try {
      const ev: EventEnvelope = {
        // Templated event type so WS8 + downstream consumers can route on
        // the operator-selected template family.
        type: `notification.${action.template_key}`,
        // Operator chose this notification at rule-creation time; we route
        // it as 'routine' by default (browse-only). For approval/threshold
        // semantics the operator would use the matching primitive directly.
        class: 'routine',
        workspaceId,
        actor: { type: 'system', id: `automation:${ruleId}` },
        needs_judgment: false,
        priority: 'normal',
        emittedAt: new Date().toISOString(),
      };
      // eventRef must dedupe re-deliveries; combine ruleId + emittedAt nano
      // so a repeat firing under the same rule (different timestamp) is a
      // distinct notification, while a JS replay of the SAME firing
      // (same emittedAt) folds into the existing inbox row.
      const eventRef = `${ruleId}:${ev.emittedAt}`;
      // The firing envelope carries `payload` (the original webhook payload)
      // + `channels` (operator's transport selection). Forward both so the
      // notification template + the fanout dispatcher have what they need.
      const payload = {
        channels: action.channels,
        template_key: action.template_key,
        firing_payload: (envelope as { payload?: unknown } | null)?.payload ?? null,
      };
      await notifications.ingestEvent(ev, eventRef, payload);
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'send.notification',
        outcome: 'success',
        durationMs: Date.now() - start,
      });
      this.executionsSinceStart += 1;
    } catch (err: any) {
      await this.writeExecution(workspaceId, {
        ruleId,
        bindingId: null,
        kind: null,
        actionName: 'send.notification',
        outcome: 'external-error',
        durationMs: Date.now() - start,
        errorMessage: err?.message || String(err),
      });
      this.executionsSinceStart += 1;
    }
  }

  /** Return a refusal reason iff the rule-authored connector action resolves to a
   *  MONEY or DESTRUCTIVE risk category — those are never "pre-approved" by mere
   *  rule authorship and must not fire on the ungated autonomous broker path.
   *  Returns null (allow) for free/outbound/release/data/read actions, and for an
   *  unknown connector/action (the dispatcher will surface that refusal precisely).
   *  Uses the SAME resolveRiskCategory the gated HTTP path uses, so reads on money
   *  connectors (which downgrade to 'data') still pass — only true money/destructive
   *  writes are blocked. */
  private classifyDestructiveRefusal(kind: string, actionName: string, input: unknown): string | null {
    const connector = getConnector(kind as Parameters<typeof getConnector>[0]);
    if (!connector) return null; // dispatcher returns 'unknown-connector' downstream
    const action = (connector.actions ?? []).find((a) => a.name === actionName);
    if (!action) return null; // dispatcher returns 'unknown-action' downstream
    const risk = resolveRiskCategory(kind as Parameters<typeof getConnector>[0], action, input);
    if (risk === 'money' || risk === 'destructive') {
      return `connector action ${kind}.${actionName} is ${risk}-risk; an automation rule cannot pre-approve a ${risk} action — route it through an approval-gated path instead`;
    }
    return null;
  }

  /** Look up the rule's createdByPrincipalId — used as the handler's
   *  principal context (matches the HTTP path where req.user → principal).
   *  Returns an empty string when the rule was deleted between publish and
   *  consume; the handler accepts an empty principal (cosmetic for audit). */
  private async resolveRulePrincipal(workspaceId: string, ruleId: string): Promise<string> {
    try {
      const r = await this.db.query<{ created_by_principal_id: string }>(
        `SELECT created_by_principal_id FROM workspace.automation_rule WHERE id = $1`,
        [ruleId],
      );
      return r.rows[0]?.created_by_principal_id ?? '';
    } catch {
      return '';
    }
  }

  private async writeExecution(
    workspaceId: string,
    row: {
      ruleId: string;
      bindingId: string | null;
      kind: string | null;
      actionName: string;
      outcome: ExecutionOutcome;
      durationMs: number;
      errorMessage?: string;
    },
  ): Promise<void> {
    try {
      await this.db.runInWorkspace({ workspaceId }, async () => {
        await this.db.query(
          `INSERT INTO workspace.automation_execution
             (workspace_id, rule_id, binding_id, kind, action_name, outcome,
              duration_ms, error_message)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            workspaceId,
            row.ruleId,
            row.bindingId,
            row.kind,
            row.actionName,
            row.outcome,
            Math.max(0, Math.round(row.durationMs)),
            row.errorMessage ?? null,
          ],
        );
      });
    } catch (err: any) {
      // Audit write failure is logged but NOT raised — the broker still acks
      // because the action either ran (handler succeeded) or was already
      // rejected (refusal recorded only in logs in the rare audit-write-fail
      // case). Crashing here would replay the firing, double-running the
      // handler — strictly worse for non-idempotent connectors.
      this.logger.error?.('connector-action broker: failed to write automation_execution', {
        workspaceId,
        ruleId: row.ruleId,
        error: err?.message || String(err),
      });
    }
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

  /** Diagnostic — how many connector.action firings the broker has
   *  processed since start. Tests poll this. */
  executions(): number {
    return this.executionsSinceStart;
  }
}

/** A short text fallback for the ChannelMessage `content` so non-widget-aware
 *  clients (and notifications/search) still have something legible. Pulls the
 *  first title/text off the Block Kit doc; defaults to a generic label. */
function widgetFallbackText(blocks: unknown[]): string {
  for (const b of blocks) {
    if (b && typeof b === 'object') {
      const bb = b as { title?: unknown; text?: unknown };
      if (typeof bb.title === 'string' && bb.title.trim()) return bb.title.trim();
      if (typeof bb.text === 'string' && bb.text.trim()) return bb.text.trim();
    }
  }
  return 'Automation update';
}
