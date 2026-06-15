// WS-CONNECTORS Phase E — HubSpot inbound webhook helpers.
//
// HubSpot v3 signatures: `X-HubSpot-Signature-v3` is HMAC-SHA256 of
// `<httpMethod><requestUri><rawBody><timestamp>` keyed by the app's
// `clientSecret`. The timestamp arrives in `X-HubSpot-Request-Timestamp`.
// 5-minute replay window.

import { hmacSha256Base64, hmacEqualsBase64, isFresh } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyHubspotSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  timestampHeader: string,
  method: string,
  requestUri: string,
  clientSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !timestampHeader || !clientSecret) return false;
  if (!/^\d+$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!isFresh(Math.floor(ts / 1000), opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const message = `${method.toUpperCase()}${requestUri}${body}${timestampHeader}`;
  return hmacEqualsBase64(hmacSha256Base64(clientSecret, message), signatureHeader);
}

/** HubSpot wraps batches; each item has subscriptionType + objectId + change. */
export function classifyHubspotEvent(event: { subscriptionType?: string; propertyName?: string }): { class: EventClass; reason: string } {
  const t = event.subscriptionType ?? '';
  if (t === 'deal.creation' || t === 'deal.deletion') return { class: 'threshold', reason: t };
  if (t === 'deal.propertyChange' && event.propertyName === 'dealstage') return { class: 'threshold', reason: 'deal_stage_changed' };
  if (t === 'contact.creation') return { class: 'mention', reason: 'new_contact' };
  if (t === 'ticket.creation' || (t === 'ticket.propertyChange' && event.propertyName === 'hs_pipeline_stage')) {
    return { class: 'threshold', reason: t };
  }
  return { class: 'routine', reason: `unmapped:${t}` };
}
