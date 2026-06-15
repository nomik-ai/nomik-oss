// WS-CONNECTORS Phase E — Cloudflare inbound webhook helpers.
//
// Cloudflare Workflows / Notifications send `X-Webhook-Signature` or
// `Cf-Webhook-Auth` shared-secret header. We support both:
//   - HMAC-SHA256 hex in X-Webhook-Signature (preferred)
//   - constant-time-compare shared secret in Cf-Webhook-Auth (fallback)

import { verifyHmacSha256Hex, hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyCloudflareSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  sharedSecretHeader: string | undefined,
  signingSecret: string,
): boolean {
  if (!signingSecret) return false;
  if (signatureHeader) return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
  if (sharedSecretHeader) return hmacEqualsHex(signingSecret, sharedSecretHeader);
  return false;
}

/** Cloudflare notifications: { alert_type, status, ... } */
export function classifyCloudflareEvent(payload: { alert_type?: string; status?: string; data?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const t = payload.alert_type ?? '';
  if (t === 'ddos_attack_l4' || t === 'ddos_attack_l7' || t === 'origin_health_check_alert') {
    return { class: 'threshold', reason: t };
  }
  if (t === 'workers_alert' && payload.status === 'failure') return { class: 'threshold', reason: 'worker_failure' };
  if (t === 'dnssec_validation_failure') return { class: 'threshold', reason: t };
  return { class: 'routine', reason: `unmapped:${t}` };
}
