// 🔵 APPLICATION — emit a `money.spent` event when an agent pays autonomously
// under a signed mandate, so the notifications subscriber lands an in-app alert
// for the operator ("Agent X paid €Y to Z — €R left").
//
// The notifications subscriber parses ENVELOPE-ONLY (safeParseEnvelope), so this
// is a hand-built envelope that conforms to EventEnvelopeSchema — no
// @nomik/platform discriminated-union variant is required. `needs_judgment: true`
// is deliberate: the classifier drops needs_judgment=false as browse-only, and we
// WANT this to reach the inbox (the operator can react — view / revoke). Subject
// is `money.spent.<ws>` (subjectFor); the subscriber listens on `money.>`.
//
// Every publish is best-effort + fire-and-forget: a money movement already
// happened and is durably recorded in grant_debit — a failed alert must never
// affect the payment or the dispatch result.

import { StringCodec } from 'nats';
import { subjectFor } from '@nomik/platform/events';

const sc = StringCodec();

/** The spend a successful mandate consume represents — surfaced by the dispatcher
 *  on DispatchSuccess.mandateSpend, then published by each caller that has a bus. */
export interface MandateSpend {
  /** The agent PRINCIPAL that paid (the mandate's requester / consume key). */
  requesterId: string;
  amount: number;
  currency?: string;
  payee?: string;
  connectorKind: string;
  grantId: string;
}

interface PublishBus {
  nc: { publish(subject: string, data: Uint8Array): void };
}

/** Build the money.spent envelope (pure — testable without a bus). */
export function buildMoneySpentEnvelope(workspaceId: string, spend: MandateSpend, emittedAt: string) {
  return {
    type: 'money.spent',
    class: 'threshold' as const,
    workspaceId,
    actor: { type: 'agent' as const, id: spend.requesterId },
    needs_judgment: true,
    priority: 'normal' as const,
    emittedAt,
    payload: {
      amount: spend.amount,
      ...(spend.currency ? { currency: spend.currency } : {}),
      ...(spend.payee ? { payee: spend.payee } : {}),
      connectorKind: spend.connectorKind,
      grantId: spend.grantId,
      agentId: spend.requesterId,
    },
  };
}

/** Publish the alert. Fire-and-forget; callers never await a delivery guarantee. */
export function publishMoneySpent(bus: PublishBus, workspaceId: string, spend: MandateSpend, emittedAt: string): void {
  const envelope = buildMoneySpentEnvelope(workspaceId, spend, emittedAt);
  bus.nc.publish(subjectFor({ type: 'money.spent', workspaceId }), sc.encode(JSON.stringify(envelope)));
}

/** A mandate spend that reserved budget but never confirmed — the leak detector
 *  surfaces it for the operator to verify at the provider (NOT auto-reversed). */
export interface StaleSpend {
  requesterId: string;
  amount: number | null;
  currency?: string;
  payee?: string;
  connectorKind?: string;
  grantId: string;
  dispatchId: string;
  reservedAt: string;
}

/** Build the `money.reservation_stale` envelope. needs_judgment=true — the
 *  operator must act (verify the payment happened, revoke/adjust the mandate). */
export function buildReservationStaleEnvelope(workspaceId: string, stale: StaleSpend, emittedAt: string) {
  return {
    type: 'money.reservation_stale',
    class: 'threshold' as const,
    workspaceId,
    actor: { type: 'agent' as const, id: stale.requesterId },
    needs_judgment: true,
    priority: 'high' as const, // unconfirmed money movement — surface above routine spend
    emittedAt,
    payload: {
      ...(stale.amount != null ? { amount: stale.amount } : {}),
      ...(stale.currency ? { currency: stale.currency } : {}),
      ...(stale.payee ? { payee: stale.payee } : {}),
      ...(stale.connectorKind ? { connectorKind: stale.connectorKind } : {}),
      grantId: stale.grantId,
      dispatchId: stale.dispatchId,
      reservedAt: stale.reservedAt,
      agentId: stale.requesterId,
    },
  };
}

/** Publish the stale-reservation flag. Fire-and-forget; the durable record is the
 *  flagged_at stamp (so the operator surface can also list these). */
export function publishReservationStale(bus: PublishBus, workspaceId: string, stale: StaleSpend, emittedAt: string): void {
  const envelope = buildReservationStaleEnvelope(workspaceId, stale, emittedAt);
  bus.nc.publish(subjectFor({ type: 'money.reservation_stale', workspaceId }), sc.encode(JSON.stringify(envelope)));
}
