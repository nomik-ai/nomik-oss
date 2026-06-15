// 🔵 APPLICATION — ACTION-APPROVAL-GATE.md P3: wake the requester on resolve.
//
// When the operator resolves a held action, the requesting agent needs to learn
// the outcome (it left the loop on the 202) and every approval surface needs the
// new state. This reuses the EXACT mechanism ConnectorActionBroker's
// `mention.agent` + `widget.render` handlers already prove:
//   - wake the requester: publish to `t.<ws>.agents.inbox.<id>` (JS) + a
//     `t.<ws>.agents.board.task.updated` nudge (core NATS) — the worker's KV
//     watcher wakes a resting agent on either.
//   - canonical transition on `t.<ws>.agents.approval.transition` — BoardService
//     fans it out to the FE as `kind:'approval'`, so the inline card.approval
//     widget flips IN PLACE to its resolved/executed tile. The card IS the
//     receipt; we deliberately do NOT post a second `system.approval` channel
//     message (it duplicated + raced the card — APPROVAL-SOTA ②).
//
// Best-effort + fail-soft: a NATS hiccup never changes the resolve result (the
// action already executed/denied; the durable truth is the ApprovalRecord + its
// audit trail). Pool-mode only — no pool ⇒ no-op (dev without NATS_OPERATOR_SEED).

import { randomUUID } from 'crypto';
import { StringCodec, headers as natsHeaders } from 'nats';
import { jsPublishWithTrace, currentTraceHeaders, trySignInboxAuthority } from '@nomik/platform';
import type { ApprovalRecord } from '@nomik/platform';
import type { Logger } from 'winston';

const sc = StringCodec();

interface EventsBusLike {
  // D-OBS-21 trace propagation needs the 3-arg publish signature with the
  // `headers` option; mirrors @types/nats.NatsConnection.publish.
  nc: { publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }): void };
  js: { publish(subject: string, data: Uint8Array, opts?: { headers?: unknown }): Promise<unknown> };
}
export interface BusPoolLike {
  getBus(workspaceId: string): Promise<EventsBusLike | null>;
}

export class ApprovalNotifier {
  constructor(
    private readonly pool: BusPoolLike,
    private readonly logger?: Logger,
    // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7 — mint the runtime-api-signed
    // X-Waker-Assertion so the agent woken by an approval RESOLUTION may use the RESOLVING human's
    // PERSONAL connector for the turn. Cross-service (runtime-api alone signs it) → injected as a
    // best-effort fn (RuntimeWakerAssertionClient). Absent ⇒ no assertion ⇒ workspace-scope (the
    // pre-D-CPBH-7 behavior). Mirrors the gateway's mintWakerAssertion dep on the DM/channel paths.
    private readonly mintWaker?: (input: { actingPrincipalId: string; agentId: string; workspaceId: string }) => Promise<string | null>,
  ) {}

  /** Announce a resolved approval to the requester + the originating channel.
   *  Call only when a decision actually flipped (not on idempotent replays).
   *
   *  APPROVAL-FLOW-REDESIGN v0.2 Phase γ — the inbox publish carries BOTH the
   *  legacy prose `content` AND the typed `approval_resolved` envelope fields
   *  (D-AP-12). The agent-worker's inbox-receive loop reads the typed fields
   *  first; legacy consumers (any subscriber on the same subject without the
   *  typed-envelope branch) keeps reading prose. No prose parsing required for
   *  the model — `decision` / `result` / `failureDetail` are typed.
   */
  async notifyResolved(record: ApprovalRecord): Promise<void> {
    try {
      const bus = await this.pool.getBus(record.workspaceId);
      if (!bus?.nc || !bus?.js) return;
      const ws = record.workspaceId;
      const text = outcomeText(record);
      const typedFields = approvalResolvedTypedFields(record);

      // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7 — the human who RESOLVED is the acting
      // principal for the turn this wakes. Mint the runtime-api-signed assertion (bound to {ws,
      // requester agent, this human}) so the resumed agent may use the resolver's PERSONAL connector
      // — and no other member's. Best-effort + fail-closed: a missing assertion only ever removes
      // capability. Advisory `actingPrincipalId` rides for the worker's mixed-batch grouping; the
      // signed `wakerAssertion` is the only value the connector resolver trusts.
      let actingPrincipalId: string | undefined;
      let wakerAssertion: string | undefined;
      if (record.approverId && this.mintWaker) {
        actingPrincipalId = record.approverId;
        wakerAssertion =
          (await this.mintWaker({ actingPrincipalId: record.approverId, agentId: record.requesterId, workspaceId: ws }).catch(() => null)) ?? undefined;
      }

      // SECURITY (inbox-authority) — this envelope is PRIVILEGED: `from: system.approval`,
      // `wakeAuthorized`, and a typed `approval_resolved`/`approval_expired` (+ approvalId). Bind all
      // of them — esp. the approvalId, so a resolution signature for approval A can't be replayed
      // onto approval B (the A3 cross-approval forgery). A prompt-injected requester can't mint this
      // (no s2s key) → a forged "your approval resolved, approve" is stripped to untrusted prose.
      // Sign defensively: if signing can't happen (no S2S key configured), we publish UNSIGNED —
      // the worker then fail-closes this envelope to no-privilege (the design's "fail-closed to
      // no-privilege, NOT to dropped message"), so delivery never breaks on a missing key.
      const typedType = typeof (typedFields as { type?: unknown }).type === 'string'
        ? (typedFields as { type: string }).type : undefined;
      const authoritySig = trySignInboxAuthority('workspaces-api', {
        workspaceId: ws, from: 'system.approval', to: record.requesterId,
        ...(typedType ? { type: typedType } : {}),
        approvalId: record.id,
        wakeAuthorized: true,
      });
      // 1) Wake the requester agent — inbox publish (immediate) + board nudge.
      const inboxMsg = {
        id: randomUUID(),
        from: 'system.approval',
        to: record.requesterId,
        threadId: ['system.approval', record.requesterId].sort().join('.'),
        content: text,
        timestamp: new Date().toISOString(),
        wakeAuthorized: true,
        systemError: false,
        ...(actingPrincipalId ? { actingPrincipalId } : {}),
        ...(wakerAssertion ? { wakerAssertion } : {}),
        ...typedFields,
        ...(authoritySig ? { authoritySig } : {}),
      };
      await jsPublishWithTrace(bus.js, `t.${ws}.agents.inbox.${record.requesterId}`, sc.encode(JSON.stringify(inboxMsg)));
      bus.nc.publish(
        `t.${ws}.agents.board.task.updated`,
        sc.encode(JSON.stringify({ taskId: record.id, owner: record.requesterId, op: 'approval' })),
        { headers: currentTraceHeaders(natsHeaders()) },
      );

      // APPROVAL-FLOW-REDESIGN v0.2 Phase γ — canonical transition event
      // (D-AP-10). Closes R2 (operator resolve doesn't publish) for the PG
      // path. The legacy `agents.approval.resolved` alias is RETIRED — every
      // consumer (WorkflowRunner included) reads the canonical subject.
      // Best-effort: a failed publish here doesn't roll back the executed /
      // failed status the row already carries — the durable truth is the
      // audit trail.
      // NDB-0 — the event carries the FULL canonical record so live consumers
      // (BoardService fan-out → the operator badge/card, HireMaterializer) render/act
      // without a read-back; the PG row stays the durable truth.
      const transitionEvent = { ...buildTransitionFromRecord(record), record };
      const transitionPayload = sc.encode(JSON.stringify(transitionEvent));
      await jsPublishWithTrace(bus.js, `t.${ws}.agents.approval.transition`, transitionPayload);

      // 2) No separate channel receipt. SOTA (APPROVAL-SOTA ②) — the card.approval
      //    widget IS the receipt: it flips in place to its resolved/executed/failed tile
      //    (rendering result + failureDetail) via the SAME transition event published
      //    above, within ~100ms. A "system.approval" line only DUPLICATED that and RACED
      //    it — the live channel message beat the card's older poll-bound read, so the
      //    feed showed "✅ Approved" above a card still spinning "Approving…". One
      //    acknowledgment, one source of truth. (Already skipped for agent.hire — whose
      //    real outcome comes from HireActiveHandler / HireBlockedHandler — now gone for
      //    every kind.) The agent still learns the outcome via the inbox wake above.
    } catch (err) {
      this.logger?.warn?.('approval notify failed', {
        approvalId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** NDB-0 (approval KV→PG drain) — announce a freshly-RAISED approval. Publishes the
   *  canonical `pending` transition (from:null) so live consumers (the operator badge,
   *  BoardService's transition subscription) see the new row without polling — the
   *  PG-path replacement for the legacy AGENT_APPROVALS KV-watch firing on the KV put.
   *  Best-effort like every notify here; the durable truth is the PG row. The requester
   *  needs no wake (it just raised it); the approver-facing notify + inline card stay
   *  with the raising tool (mcp-agent-server), which owns the channel plane. */
  async notifyRequested(record: ApprovalRecord): Promise<void> {
    try {
      const bus = await this.pool.getBus(record.workspaceId);
      if (!bus?.js) return;
      const ev = {
        approvalId: record.id,
        workspaceId: record.workspaceId,
        from: null,
        to: record.status, // 'pending'
        at: record.createdAt,
        by: `agent:${record.requesterId}`,
        ...(record.hire ? { hire: { state: 'requested', role: record.hire.role } } : {}),
        backend: 'pg' as const,
        // NDB-0 — full canonical record for live consumers (see notifyResolved).
        record,
      };
      await jsPublishWithTrace(
        bus.js,
        `t.${record.workspaceId}.agents.approval.transition`,
        sc.encode(JSON.stringify(ev)),
      );

      // NOTIFICATION-ENGINE — also emit the WS8 `gate.needs_approval` envelope so
      // the notifications subscriber (listening on `gate.>` on THIS same account
      // connection) fans the pending approval out to push + email + the inbox, with
      // an inline Approve/Deny action token. Core publish, like the money.> alerts;
      // the durable ApprovalRecord is the source of truth, so a drop here only costs
      // the out-of-band ping. Best-effort, isolated so it never affects the resolve.
      try {
        const action = (record as { action?: { kind?: string; connectorKind?: string; actionName?: string } }).action;
        const risk = (record as { riskCategory?: string }).riskCategory;
        const tool = action?.actionName ?? action?.connectorKind ?? action?.kind ?? 'an action';
        const envelope = {
          type: 'gate.needs_approval',
          class: 'approval',
          workspaceId: record.workspaceId,
          actor: { type: 'agent', id: record.requesterId },
          needs_judgment: true,
          priority: risk === 'money' || risk === 'destructive' ? 'high' : 'normal',
          emittedAt: new Date().toISOString(),
          payload: {
            eventId: `gate:${record.id}`,
            approvalId: record.id,
            tool,
            riskCategory: risk ?? null,
          },
        };
        bus.nc.publish(`gate.needs_approval.${record.workspaceId}`, sc.encode(JSON.stringify(envelope)));
      } catch (emitErr) {
        this.logger?.debug?.('gate.needs_approval emit failed (best-effort)', {
          approvalId: record.id,
          error: emitErr instanceof Error ? emitErr.message : String(emitErr),
        });
      }
    } catch (err) {
      this.logger?.warn?.('approval requested-notify failed', {
        approvalId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Publish ONLY the canonical transition event (full record) for live FE fan-out — no inbox
   *  wake, no channel receipt. Used for INTERMEDIATE hire states (approved → carrying-out, and the
   *  BLOCKED rest state) so the approval card animates Hiring… without a duplicate requester wake;
   *  the terminal state rides notifyResolved. Best-effort like every notify here. */
  async notifyTransition(record: ApprovalRecord): Promise<void> {
    try {
      const bus = await this.pool.getBus(record.workspaceId);
      if (!bus?.js) return;
      const transitionEvent = { ...buildTransitionFromRecord(record), record };
      await jsPublishWithTrace(
        bus.js,
        `t.${record.workspaceId}.agents.approval.transition`,
        sc.encode(JSON.stringify(transitionEvent)),
      );
    } catch (err) {
      this.logger?.warn?.('approval transition-notify failed', {
        approvalId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** NDB-0 — announce a requester-RETRACTED approval (transition-only). No inbox wake:
   *  the requester cancelled it themselves; consumers (badges, WorkflowRunner) just need
   *  the canonical pending→cancelled transition. */
  async notifyCancelled(record: ApprovalRecord): Promise<void> {
    try {
      const bus = await this.pool.getBus(record.workspaceId);
      if (!bus?.js) return;
      const transitionEvent = { ...buildTransitionFromRecord(record), record };
      await jsPublishWithTrace(
        bus.js,
        `t.${record.workspaceId}.agents.approval.transition`,
        sc.encode(JSON.stringify(transitionEvent)),
      );
    } catch (err) {
      this.logger?.warn?.('approval cancelled-notify failed', {
        approvalId: record.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * v0.2 Phase γ — build the typed inbox-envelope overlay for an approval the
 * platform just settled. Mirrors the InboxDeliveryOpts shape in
 * agent-runtime/shared/inboxEnvelope.ts (workspaces-api can't import the
 * agent-runtime package; the field set is duplicated here for the wire and
 * the worker's inbox-receive loop reads them by name).
 *
 *   - executed → decision='approve' + result (the platform's server-execute
 *     output, D-AG-5 / D-AP-1). Agent reads + continues; does NOT re-perform.
 *   - failed   → decision='approve' + failureDetail. Agent decides retry vs
 *     escalate.
 *   - approved → decision='approve' (no result yet — adhoc OR a connector
 *     action that hasn't transitioned yet; the next transition publishes
 *     again with result/failureDetail).
 *   - denied   → decision='deny' + approvalReason (the operator's rationale).
 */
function approvalResolvedTypedFields(record: ApprovalRecord): Record<string, unknown> {
  const base: Record<string, unknown> = {
    type: 'approval_resolved',
    approvalId: record.id,
    ...(record.approverId ? { resolvedBy: `human:${record.approverId}` } : {}),
  };
  switch (record.status) {
    case 'executed':
      return { ...base, decision: 'approve', ...(record.result !== undefined ? { result: record.result } : {}) };
    case 'failed':
      return {
        ...base,
        decision: 'approve',
        ...(record.failureDetail ? { failureDetail: record.failureDetail } : {}),
      };
    case 'approved':
    case 'carrying-out':
      return { ...base, decision: 'approve' };
    case 'denied': {
      const reason = record.audit.find((e) => e.event === 'denied')?.detail;
      return { ...base, decision: 'deny', ...(reason ? { approvalReason: reason } : {}) };
    }
    case 'expired':
      // Distinct envelope type so the agent's inbox loop drops the request
      // (no decision will come) rather than waiting forever. Emitted by the
      // ApprovalSweepScheduler when it expires a pending row.
      return { type: 'approval_expired', approvalId: record.id };
    default:
      // Other non-resolved terminals (cancelled) are emitted by cancel();
      // they don't flow through this notifier.
      return base;
  }
}

/**
 * v0.2 D-AP-10 — translate a settled ApprovalRecord into the canonical
 * `ApprovalTransitionEvent` shape published on `t.<ws>.agents.approval.transition`.
 * For the PG path, the FROM state depends on the terminal: executed/failed
 * comes from `carrying-out`; approved/denied/expired/cancelled come from
 * `pending`. (PG doesn't model the precise pre-image; this maps from the
 * canonical state machine D-AP-7.)
 */
function buildTransitionFromRecord(record: ApprovalRecord): Record<string, unknown> {
  const at = record.decidedAt ?? record.executedAt ?? record.failedAt ?? record.expiredAt ?? record.cancelledAt ?? new Date().toISOString();
  const fromState: string | null = (() => {
    switch (record.status) {
      case 'executed':
      case 'failed':
        return 'carrying-out';
      case 'approved':
      case 'denied':
      case 'expired':
      case 'cancelled':
        return 'pending';
      case 'carrying-out':
        return 'approved';
      default:
        return null;
    }
  })();
  const by = record.approverId ? `human:${record.approverId}` : 'system';
  const denyReason = record.audit.find((e) => e.event === 'denied')?.detail;
  return {
    approvalId: record.id,
    workspaceId: record.workspaceId,
    from: fromState,
    to: record.status,
    at,
    by,
    ...(denyReason ? { reason: denyReason } : {}),
    ...(record.result !== undefined ? { result: record.result } : {}),
    ...(record.failureDetail ? { failureDetail: record.failureDetail } : {}),
    ...(record.hire ? { hire: { state: 'unknown', role: record.hire.role } } : {}),
    backend: 'pg' as const,
  };
}

export function outcomeText(record: ApprovalRecord): string {
  const a = record.action;
  const label = a.summary || `${a.connectorKind ?? ''}.${a.actionName ?? ''}`.replace(/^\.|\.$/g, '') || 'action';
  switch (record.status) {
    case 'executed':
      return `✅ Approved + executed: ${label}`;
    case 'failed':
      return `⚠️ Approved but execution failed: ${label}`;
    case 'denied': {
      const reason = record.audit.find((e) => e.event === 'denied')?.detail;
      return `🚫 Denied: ${label}${reason ? ` — ${reason}` : ''}`;
    }
    case 'approved':
      return `✅ Approved: ${label}`;
    case 'expired':
      return `⏰ Expired without a decision: ${label}`;
    default:
      return `Approval ${record.status}: ${label}`;
  }
}
