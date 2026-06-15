// WS-CONNECTORS Phase E — Salesforce inbound webhook helpers.
//
// Salesforce has multiple inbound patterns:
//   - Outbound Messages (SOAP, cert-based — deferred to v2; too heavy)
//   - Platform Events via CometD (subscription model, also deferred)
//   - Custom webhook from Apex with an HMAC header (community pattern)
//
// For v1 we support the custom-Apex-HMAC pattern: header
// `X-Salesforce-Signature` = HMAC-SHA256(secret, rawBody) hex.

import { verifyHmacSha256Hex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifySalesforceSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  return verifyHmacSha256Hex(rawBody, signatureHeader, signingSecret);
}

/** Salesforce custom webhooks ship a record envelope:
 *  { sobjectType, recordId, changeType, fields: {...} } */
export function classifySalesforceEvent(payload: { sobjectType?: string; changeType?: string; fields?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const t = payload.sobjectType ?? '';
  const c = payload.changeType ?? '';
  if (t === 'Opportunity') {
    const stage = (payload.fields as any)?.StageName;
    if (stage === 'Closed Won' || stage === 'Closed Lost') return { class: 'threshold', reason: `opportunity.${stage}` };
    return { class: 'routine', reason: `opportunity.${c}` };
  }
  if (t === 'Lead' && c === 'CREATE') return { class: 'mention', reason: 'new_lead' };
  if (t === 'Case' && c === 'CREATE') return { class: 'mention', reason: 'new_case' };
  if (t === 'Task' && c === 'CREATE') return { class: 'mention', reason: 'new_task_assigned' };
  return { class: 'routine', reason: `unmapped:${t}.${c}` };
}
