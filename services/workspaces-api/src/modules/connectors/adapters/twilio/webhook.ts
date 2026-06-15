// WS-CONNECTORS Phase E — Twilio inbound webhook helpers.
//
// Twilio's request validation is HMAC-SHA1 over `<fullUrl><sorted-form-params>`
// base64-encoded; arrives in `X-Twilio-Signature`. The auth token (not a
// separate signing secret) is what signs — same one used for outbound API
// calls. Form params must be sorted by name + concatenated as `<name><value>`
// pairs with NO separator.

import { hmacSha1Base64, hmacEqualsBase64 } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyTwilioSignature(
  fullUrl: string,
  formParams: Record<string, string>,
  signatureHeader: string,
  authToken: string,
): boolean {
  if (!signatureHeader || !authToken || !fullUrl) return false;
  const sortedKeys = Object.keys(formParams).sort();
  let message = fullUrl;
  for (const k of sortedKeys) {
    message += k + (formParams[k] ?? '');
  }
  const expected = hmacSha1Base64(authToken, message);
  return hmacEqualsBase64(expected, signatureHeader);
}

/** Twilio inbound: messages (SMS in), calls (voice events), delivery status. */
export function classifyTwilioEvent(formParams: { MessageStatus?: string; CallStatus?: string; SmsStatus?: string; Body?: string }): { class: EventClass; reason: string } {
  // Inbound SMS (a body + a Body field): mention.
  if (typeof formParams.Body === 'string' && formParams.Body.length) {
    return { class: 'mention', reason: 'inbound_sms' };
  }
  // Voice call connected: routine.
  if (formParams.CallStatus === 'completed' || formParams.CallStatus === 'in-progress') {
    return { class: 'routine', reason: `call.${formParams.CallStatus}` };
  }
  // Delivery failure: threshold.
  const status = formParams.MessageStatus ?? formParams.SmsStatus;
  if (status === 'failed' || status === 'undelivered') {
    return { class: 'threshold', reason: `delivery.${status}` };
  }
  return { class: 'routine', reason: `status:${status ?? '?'}` };
}
