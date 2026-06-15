// WS-CONNECTORS Phase C scaffold — Zapier inbound webhook helpers.
//
// The real receiver wiring lands in Phase E (handoff §6C); this module
// pre-builds the HMAC signature verifier + the event-classifier shell so
// Phase E only needs to wire them into a route. Exposed here so the unit
// test can lock the signature math without standing up a controller.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ZapierCredential } from './client';

/** Verify a Zapier inbound webhook against the binding's `signing_secret`.
 *  Signature header is `X-Zapier-Signature: t=<unix>,v1=<hex-hmac>` where
 *  the HMAC is computed over `<t>.<rawBody>` with SHA-256.
 *
 *  Returns true when the signature matches AND `t` is within the freshness
 *  window (default 5 minutes); false otherwise. Constant-time comparison.
 *  Throws only on malformed inputs — Phase E maps that to a 401 + audit. */
export function verifyZapierSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  if (!signingSecret) return false;

  // Parse "t=<unix>,v1=<hex>". Order-independent.
  const parts = signatureHeader.split(',').map((p) => p.trim());
  let timestamp: string | undefined;
  let provided: string | undefined;
  for (const p of parts) {
    if (p.startsWith('t=')) timestamp = p.slice(2);
    else if (p.startsWith('v1=')) provided = p.slice(3);
  }
  if (!timestamp || !provided) return false;
  if (!/^\d+$/.test(timestamp)) return false;

  const t = Number(timestamp);
  const nowSec = Math.floor((opts.now?.() ?? Date.now()) / 1000);
  const freshness = opts.freshnessSeconds ?? 300; // 5 min default
  if (Math.abs(nowSec - t) > freshness) return false;

  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = createHmac('sha256', signingSecret).update(`${t}.${body}`).digest('hex');

  // timingSafeEqual requires equal length. If hex strings differ in length,
  // bail without comparing (constant-time isn't meaningful when shapes mismatch).
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'));
}

/** Extract the workspace's signing secret from the binding credential, or
 *  null when not configured (operator hasn't set up the inbound side yet). */
export function getZapierSigningSecret(cred: ZapierCredential | null | undefined): string | null {
  if (!cred || typeof cred !== 'object') return null;
  return typeof cred.signing_secret === 'string' && cred.signing_secret ? cred.signing_secret : null;
}

/** Classify a Zapier inbound payload into one of the platform's 4 event
 *  classes. Default = routine. Phase E may refine with per-Zap routing rules. */
export type ZapierEventClass = 'mention' | 'threshold' | 'routine' | 'approval';

export function classifyZapierEvent(payload: Record<string, unknown>): {
  class: ZapierEventClass;
  reason: string;
} {
  // If payload explicitly tags itself, honor it.
  const explicit = (payload as any)?.nomik_event_class;
  if (explicit === 'mention' || explicit === 'threshold' || explicit === 'approval' || explicit === 'routine') {
    return { class: explicit, reason: 'explicit_payload_tag' };
  }
  // Mention heuristic: payload has a "mention" / "@" field.
  if (typeof (payload as any)?.mention === 'string' || typeof (payload as any)?.mentioned_user === 'string') {
    return { class: 'mention', reason: 'mention_field_present' };
  }
  // Approval heuristic: payload has an "approval_required" flag.
  if ((payload as any)?.approval_required === true) {
    return { class: 'approval', reason: 'approval_required_flag' };
  }
  return { class: 'routine', reason: 'default' };
}
