// WS-CONNECTORS Phase E — Slack inbound webhook (Events API) helpers.
//
// Slack uses two headers:
//   X-Slack-Signature: v0=<hex-hmac>
//   X-Slack-Request-Timestamp: <unix-seconds>
// where HMAC-SHA256(secret, `v0:${timestamp}:${rawBody}`).
//
// Replay window: 5 minutes (Slack's documented recommendation).

import { hmacSha256Hex, hmacEqualsHex, isFresh } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifySlackSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  timestampHeader: string,
  signingSecret: string,
  opts: { freshnessSeconds?: number; now?: () => number } = {},
): boolean {
  if (!signatureHeader || !timestampHeader || !signingSecret) return false;
  if (!signatureHeader.startsWith('v0=')) return false;
  const provided = signatureHeader.slice(3);
  if (!/^\d+$/.test(timestampHeader)) return false;
  const ts = Number(timestampHeader);
  if (!isFresh(ts, opts.freshnessSeconds ?? 300, opts.now?.() ?? Date.now())) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, `v0:${ts}:${body}`);
  return hmacEqualsHex(expected, provided);
}

/** Classify a Slack Events-API event. The `type` field on the inner event
 *  identifies the shape; `app_mention` is the canonical mention; URL
 *  verification handshakes are a class of their own (the receiver layer
 *  short-circuits them with the challenge response). */
export function classifySlackEvent(payload: Record<string, unknown>): { class: EventClass; reason: string } {
  if ((payload as any)?.type === 'url_verification') {
    return { class: 'routine', reason: 'url_verification_handshake' };
  }
  const evt = (payload as any)?.event;
  if (!evt) return { class: 'routine', reason: 'no_event_block' };
  const type = evt.type as string | undefined;
  switch (type) {
    case 'app_mention':
      return { class: 'mention', reason: 'app_mention' };
    case 'message':
      // Direct messages count as mentions; channel messages w/o a mention are routine.
      if (evt.channel_type === 'im') return { class: 'mention', reason: 'direct_message' };
      return { class: 'routine', reason: 'channel_message' };
    case 'reaction_added':
    case 'reaction_removed':
      return { class: 'routine', reason: 'reaction' };
    case 'team_join':
    case 'channel_created':
      return { class: 'routine', reason: type };
    default:
      return { class: 'routine', reason: `unmapped:${type ?? '?'}` };
  }
}
