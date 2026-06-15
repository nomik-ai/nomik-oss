// WS5 voice PR1 — LiveKit inbound webhook helpers.
//
// LiveKit signs every webhook as an HS256 JWT carrying a sha256 hash of the
// request body; the token arrives in the `Authorization: Bearer <jwt>` header.
// The signature is HMAC-SHA256 over `<headerB64>.<payloadB64>` keyed by the
// LiveKit API secret. (The voice module's LiveKitWebhookController uses the
// richer livekit-server-sdk `WebhookReceiver` for the live dispatch path; this
// adapter is the connector-registry classifier that fits the shared
// verify/classify webhook contract — webhooks/dispatcher.ts.)
//
// V-18: verifying ONLY the HMAC over header.payload is not enough — without the
// `sha256` body-hash claim a captured valid token can be replayed against ANY
// forged body, and without `exp` it can be replayed forever. We now bind both,
// matching the SDK WebhookReceiver's guarantees, so the connector-registry path
// is no longer weaker than the live dispatch path.

import crypto from 'node:crypto';
import type { EventClass } from '@nomik/platform/events';

export function verifyLiveKitSignature(
  apiSecret: string,
  authHeader: string,
  rawBody: string | Buffer,
): boolean {
  if (!authHeader?.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7);
  const [headerB64, payloadB64, sigB64] = token.split('.');
  if (!headerB64 || !payloadB64 || !sigB64) return false;

  // 1. Signature over header.payload (HMAC-SHA256, base64url).
  const expected = crypto
    .createHmac('sha256', apiSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sigB64);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return false;

  // 2. Decode the now-signature-verified payload.
  let payload: { sha256?: unknown; exp?: unknown };
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as typeof payload;
  } catch {
    return false;
  }

  // 3. Expiry — reject a token past its `exp` (bounds the replay window).
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return false;

  // 4. Body-hash binding — the token's `sha256` claim MUST match THIS request
  //    body's hash, else a captured valid token could be replayed with a forged
  //    body. LiveKit emits the hash as standard base64.
  if (typeof payload.sha256 !== 'string' || payload.sha256.length === 0) return false;
  const bodyHash = crypto.createHash('sha256').update(rawBody).digest('base64');
  const claimBuf = Buffer.from(payload.sha256);
  const hashBuf = Buffer.from(bodyHash);
  if (claimBuf.length !== hashBuf.length) return false;
  return crypto.timingSafeEqual(claimBuf, hashBuf);
}

/** LiveKit room/participant lifecycle → event class. room/participant
 *  *started/joined* is a new presence signal (mention); finished/left and
 *  everything else is bookkeeping (routine). */
export function classifyLiveKitEvent(payload: Record<string, unknown>): {
  class: EventClass;
  reason: string;
} {
  const event = String((payload as { event?: unknown })?.event ?? '');
  switch (event) {
    case 'room_started':
    case 'participant_joined':
      return { class: 'mention', reason: `livekit:${event}` };
    case 'room_finished':
    case 'participant_left':
      return { class: 'routine', reason: `livekit:${event}` };
    default:
      return { class: 'routine', reason: `livekit:unmapped:${event}` };
  }
}
