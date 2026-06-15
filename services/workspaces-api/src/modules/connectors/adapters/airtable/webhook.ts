// WS-CONNECTORS Phase E — Airtable inbound webhook helpers.
//
// Airtable signs with `X-Airtable-Content-MAC` — HMAC-SHA256 over the raw
// body keyed by the webhook's `macSecretBase64` (which the operator obtains
// when creating the webhook via Airtable's API).

import { verifyHmacSha256Base64 } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyAirtableSignature(rawBody: string | Buffer, signatureHeader: string, macSecretBase64: string): boolean {
  return verifyHmacSha256Base64(rawBody, signatureHeader, macSecretBase64);
}

/** Airtable webhook payloads ship a `payloads[]` array (each is one change
 *  batch). For classification we look at the first changed records' action. */
export function classifyAirtableEvent(payload: { payloads?: Array<{ actionMetadata?: { source?: string }; changedTablesById?: Record<string, unknown> }> }): { class: EventClass; reason: string } {
  const first = payload.payloads?.[0];
  if (!first) return { class: 'routine', reason: 'no_payload' };
  const source = first.actionMetadata?.source ?? '';
  // User edits via the UI → mention; automation / formAdd → routine.
  if (source === 'client' || source === 'extension') return { class: 'mention', reason: `change:${source}` };
  return { class: 'routine', reason: `change:${source}` };
}
