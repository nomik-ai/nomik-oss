// 🟡 INFRASTRUCTURE LAYER — HireBlockedHandler.
//
// Per-workspace subscription on `t.<wsId>.hire.*.BLOCKED_FLEET_DORMANT`. On
// event, publishes a card.connect widget INLINE into the originating channel
// (event.channelId) so the operator sees the Connect button right where they
// hired from — not in #global. Eliminates the structural need for the
// pre-PR1 prompt-engineered "PLEASE call oracle.suggest_connector"
// instruction (which biased Nomik to post to #global anyway).
//
// Failure modes:
//   - event.channelId absent → cannot post anywhere meaningful; logs + skips.
//     The widget WILL still appear when the operator opens the workspace
//     because PR2's stateful CardApprovalView shows a BLOCKED footer
//     directly on the original approval card.
//   - publish throws → logged but never propagated; the periodic
//     StuckAgentReconciler (PR3) still recovers the hire on the next sweep
//     if a provider gets connected outside the channel-card flow.
//
// Wired via NatsConnectionProvider.onFirstOpen so each workspace's account-scoped
// connection gets its own subscription; idempotent re-attach via per-ws subs Map.

import { v4 as uuidv4 } from 'uuid';
import { StringCodec, headers as natsHeaders, type Subscription, type Codec } from 'nats';
import { createLogger, withNatsTrace, currentTraceHeaders } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'HireBlockedHandler' });

import type { NatsConnectionProvider, WorkspaceNats } from './NatsConnectionProvider';
import type { HireEvent } from '../../domain/hire/HireEvent';
import { HireState } from '../../domain/hire/HireState';
import { buildLlmConnectorWidget, type LlmConnectorKind } from './connectorWidget';

const SYSTEM_HIRE_SENDER = 'system.hire';
/** Default LLM kind suggested when a hire blocks. The operator's repro had
 *  Nomik running on NOMIK_ORACLE_ANTHROPIC_KEY + fleet agents needing a
 *  workspace Anthropic connector — so Anthropic is the dominant unblock path.
 *  Operator can still pick a different provider in the connector settings UI;
 *  the card just speeds up the obvious case. */
const DEFAULT_KIND: LlmConnectorKind = 'anthropic';

export class HireBlockedHandler {
  private readonly sc: Codec<string> = StringCodec();
  private readonly subs = new Map<string, Subscription>();
  /** Per-hire emission ledger — a hire can transition BLOCKED → PROVISIONING
   *  (StuckAgentReviver retry) → BLOCKED again if the connector activate
   *  didn't actually fix the underlying provider problem. Without this guard
   *  the channel would accumulate one connect card per failed retry. Cleared
   *  on stop(); a process restart resets the ledger (acceptable — the card
   *  is idempotent at the connector-flow level: clicking a stale card is a
   *  no-op if the workspace already has a provider). */
  private readonly emittedHires = new Set<string>();
  private started = false;

  constructor(private readonly pool: NatsConnectionProvider) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.pool.onFirstOpen(async (ws) => {
      this.subscribeWorkspace(ws.workspaceId, ws);
    });
    logger.info('HireBlockedHandler: started (registered per-workspace bootstrap)');
  }

  stop(): void {
    for (const [wsId, sub] of this.subs) {
      try { sub.unsubscribe(); } catch { /* already closed */ }
      this.subs.delete(wsId);
    }
    this.emittedHires.clear();
    this.started = false;
  }

  private subscribeWorkspace(workspaceId: string, ws: WorkspaceNats): void {
    if (this.subs.has(workspaceId)) return;
    // Wildcard middle segment matches every hireId; trailing state segment
    // is BLOCKED_FLEET_DORMANT only (we don't react to ACTIVE/DENIED here).
    const subject = `t.${workspaceId}.hire.*.${HireState.BLOCKED_FLEET_DORMANT}`;
    const sub = ws.connection().subscribe(subject);
    this.subs.set(workspaceId, sub);
    void (async () => {
      try {
        for await (const msg of sub) {
          // D-OBS-21 — join the hire-lifecycle publisher's trace (HireRunner emits
          // BLOCKED_FLEET_DORMANT with trace headers) so the connect-card emit
          // appears as one waterfall span with the hire flow.
          await withNatsTrace(msg, 'nats.handle.hire_blocked', async () => {
            await this.handle(workspaceId, ws, msg.data);
          });
        }
      } catch (err) {
        logger.warn(`HireBlockedHandler[ws=${workspaceId}] subscription ended`, {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    })().catch(() => { /* unreachable */ });
  }

  private async handle(workspaceId: string, ws: WorkspaceNats, data: Uint8Array): Promise<void> {
    let event: HireEvent | null = null;
    try {
      event = JSON.parse(this.sc.decode(data)) as HireEvent;
    } catch (err) {
      logger.warn(`HireBlockedHandler[ws=${workspaceId}] malformed event`, {
        err: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (!event || event.state !== HireState.BLOCKED_FLEET_DORMANT) return;
    if (event.workspaceId !== workspaceId) {
      // Defense in depth — should be impossible because the subject is
      // wsId-scoped and the per-workspace account isolates publishes.
      return;
    }
    if (!event.channelId) {
      // Hires that came through a non-channel surface (e.g., admin API)
      // don't have a back-anchor; the PR2 stateful widget on the original
      // approval card is the only inline cue.
      logger.debug(`HireBlockedHandler[ws=${workspaceId}] hire ${event.hireId} blocked but channelId absent`);
      return;
    }
    // Dedupe — a hire flips back to BLOCKED if a connector-retry didn't
    // actually fix the provider gap (e.g., the operator pasted an invalid
    // key, or a different LLM kind is required). Emit the card ONCE per
    // hire; the existing card already in the channel still routes to the
    // same connector endpoint.
    const ledgerKey = `${workspaceId}.${event.hireId}`;
    if (this.emittedHires.has(ledgerKey)) {
      logger.debug(`HireBlockedHandler[ws=${workspaceId}] hire ${event.hireId} card already emitted; skipping duplicate`);
      return;
    }
    this.emittedHires.add(ledgerKey);
    await this.emitConnectorCard(ws, event);
  }

  private async emitConnectorCard(ws: WorkspaceNats, event: HireEvent): Promise<void> {
    try {
      const reason = `The ${event.role} agent is created but cannot start — this workspace needs an active LLM provider. Click below to connect Anthropic and bring it online (other providers also work; pick from Connectors settings).`;
      const widget = buildLlmConnectorWidget(DEFAULT_KIND, reason, event.workspaceId, `hire-blocked.${event.hireId}`);
      const channelId = event.channelId!;
      const targetTo = channelId.startsWith('channel.') ? channelId : `channel.${channelId}`;
      const subject = `t.${event.workspaceId}.agents.inbox.${targetTo}`;
      const payload = {
        id: uuidv4(),
        from: SYSTEM_HIRE_SENDER,
        to: targetTo,
        content: `⚠️ ${event.role} agent created but blocked — connect an LLM provider to bring it online.`,
        widget,
        timestamp: new Date().toISOString(),
        // No `thread` field: card.connect is a top-level operator prompt
        // and must land in the channel transcript (not a thread sub-cache)
        // so the live channel WS delivers it without a page refresh. Mirrors
        // the mcp-agent-server emitApprovalWidget channel-level fix.
      };
      ws.connection().publish(subject, this.sc.encode(JSON.stringify(payload)), { headers: currentTraceHeaders(natsHeaders()) });

      // NOTIFICATION-ENGINE — also raise a real WS8 `hire.blocked` notification so the
      // blocked hire reaches the operator OFF-app (push + email), not only as an
      // in-channel card they'd miss if Nomik is closed. The workspaces-api WS8
      // subscriber (sub `hire.>` on the same account) ingests it → render "<role> is
      // hired but waiting" → deep-link /manage/connectors. Fan to the workspace (any
      // member can connect a provider). Dedup'd already by emittedHires; eventId is a
      // second guard at the inbox. Best-effort — never blocks the card.
      try {
        const ev = {
          type: 'hire.blocked',
          class: 'mention',
          workspaceId: event.workspaceId,
          actor: { type: 'system', id: SYSTEM_HIRE_SENDER },
          needs_judgment: true,
          priority: 'high',
          emittedAt: new Date().toISOString(),
          payload: { eventId: `hire-blocked:${event.hireId}`, role: event.role },
        };
        ws.connection().publish(`hire.blocked.${event.workspaceId}`, this.sc.encode(JSON.stringify(ev)));
      } catch (notifyErr) {
        logger.debug?.(`HireBlockedHandler[ws=${event.workspaceId}] hire.blocked notify emit failed (best-effort)`, {
          hireId: event.hireId,
          err: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        });
      }

      logger.info(`HireBlockedHandler[ws=${event.workspaceId}] emitted connect card`, {
        hireId: event.hireId,
        channelId,
        role: event.role,
      });
    } catch (err) {
      logger.warn(`HireBlockedHandler[ws=${event.workspaceId}] emit failed`, {
        hireId: event.hireId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
