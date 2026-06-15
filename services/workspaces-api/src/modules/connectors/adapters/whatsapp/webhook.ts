// WS-CONNECTORS Phase E — WhatsApp / Meta Graph webhook helpers.
//
// Meta uses `X-Hub-Signature-256: sha256=<hex>` over the raw body keyed by
// the app's secret. Identical math to GitHub but the prefix is the same.

import { verifyHmacSha256Hex, stripSigPrefix } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyWhatsappSignature(rawBody: string | Buffer, signatureHeader: string, appSecret: string): boolean {
  if (!signatureHeader) return false;
  const stripped = stripSigPrefix(signatureHeader, ['sha256=']);
  return verifyHmacSha256Hex(rawBody, stripped, appSecret);
}

export interface WhatsappRoutedChange {
  phoneNumberId: string;
  change: { field?: string; value?: Record<string, unknown> };
}

/** Tech-Provider (Model A) routing. Meta posts every tenant's events to ONE
 *  app-level URL; the only tenant key is `value.metadata.phone_number_id`. A
 *  single webhook POST may batch multiple entries/changes spanning DIFFERENT
 *  phone numbers (and therefore different tenants), so the app-level receiver
 *  must fan out per change. This flattens entry[].changes[] into one routed
 *  unit per change, dropping any change with no phone_number_id (status-only
 *  payloads without metadata can't be tenant-routed). */
export function extractWhatsappRoutedChanges(
  payload: { entry?: Array<{ changes?: Array<{ field?: string; value?: Record<string, unknown> }> }> },
): WhatsappRoutedChange[] {
  const out: WhatsappRoutedChange[] = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const meta = (change.value as { metadata?: { phone_number_id?: unknown } } | undefined)?.metadata;
      const pnid = typeof meta?.phone_number_id === 'string' ? meta.phone_number_id : null;
      if (pnid) out.push({ phoneNumberId: pnid, change });
    }
  }
  return out;
}

/** Meta WABA payload: { entry: [{ changes: [{ field, value }]}] }.
 *
 *  Fields we map:
 *    messages                        → inbound message or delivery status
 *    message_template_status_update  → template approved/rejected/etc.
 *    account_alerts                  → tier downgrade / quality drop / phone-number warning
 *    account_review_update           → WABA review state change
 *
 *  Other fields fall through to `routine.unmapped` so the audit row still
 *  carries the kind+field for the Triggers tab. */
export function classifyWhatsappEvent(payload: { entry?: Array<{ changes?: Array<{ field?: string; value?: Record<string, unknown> }> }> }): { class: EventClass; reason: string } {
  const change = payload.entry?.[0]?.changes?.[0];
  const field = change?.field ?? '';
  const val = (change?.value as any) ?? {};
  if (field === 'messages') {
    if (Array.isArray(val.messages) && val.messages.length > 0) {
      return { class: 'mention', reason: 'inbound_message' };
    }
    if (Array.isArray(val.statuses) && val.statuses.length > 0) {
      const s = val.statuses[0]?.status;
      if (s === 'failed') return { class: 'threshold', reason: 'message_failed' };
      return { class: 'routine', reason: `delivery.${s ?? '?'}` };
    }
  }
  if (field === 'message_template_status_update') {
    const ev = String(val.event ?? '').toUpperCase();
    if (ev === 'APPROVED') return { class: 'routine', reason: 'template_approved' };
    if (ev === 'REJECTED') return { class: 'threshold', reason: 'template_rejected' };
    if (ev === 'PAUSED' || ev === 'FLAGGED') return { class: 'threshold', reason: `template_${ev.toLowerCase()}` };
    return { class: 'routine', reason: `template_${ev.toLowerCase() || 'updated'}` };
  }
  if (field === 'account_alerts' || field === 'account_review_update' || field === 'phone_number_quality_update') {
    // Tier downgrades / quality drops / WABA review failures all imply
    // operator intervention — threshold so it surfaces on the Triggers tab
    // and is matchable by alerting automations.
    return { class: 'threshold', reason: `account.${field}` };
  }
  return { class: 'routine', reason: field ? `unmapped.${field}` : 'unmapped' };
}
