// WS-CONNECTORS Phase E — Revolut Business inbound webhook helpers.
//
// Header `Revolut-Signature` — `v1=<hex>` HMAC-SHA256 over
// `<requestTimestamp>.<rawBody>`. Timestamp in `Revolut-Request-Timestamp`.

import { hmacSha256Hex, hmacEqualsHex, isFresh, stripSigPrefix } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyRevolutSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  timestampHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !timestampHeader || !signingSecret) return false;
  if (!/^\d+$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!isFresh(Math.floor(ts / 1000), opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const provided = stripSigPrefix(signatureHeader, ['v1=']);
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, `${ts}.${body}`);
  return hmacEqualsHex(expected, provided);
}

/** Revolut events: TransactionCreated, TransactionStateChanged, PayoutStateChanged. */
export function classifyRevolutEvent(payload: { event?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const e = payload.event ?? '';
  if (e === 'TransactionCreated') return { class: 'threshold', reason: 'transaction_created' };
  if (e === 'TransactionStateChanged') {
    const state = (payload.data as any)?.new_state;
    if (state === 'completed') return { class: 'threshold', reason: 'transaction_completed' };
    if (state === 'failed' || state === 'reverted' || state === 'declined') {
      return { class: 'threshold', reason: `transaction.${state}` };
    }
    return { class: 'routine', reason: `transaction.${state ?? '?'}` };
  }
  if (e === 'PayoutStateChanged') return { class: 'threshold', reason: 'payout_state_change' };
  return { class: 'routine', reason: `unmapped:${e}` };
}
