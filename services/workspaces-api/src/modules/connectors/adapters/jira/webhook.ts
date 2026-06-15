// WS-CONNECTORS Phase E — Jira inbound webhook helpers.
//
// Jira Cloud webhooks ship `X-Atlassian-Webhook-Identifier` + (when
// configured) a JWT in `Authorization: JWT <token>` for Connect apps.
// For the simpler "webhook URL + secret" pattern, the operator's
// configured secret arrives in `X-Hub-Signature` (`sha256=<hex>` format).

import { verifyHmacSha256Hex, stripSigPrefix } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyJiraSignature(rawBody: string | Buffer, signatureHeader: string, signingSecret: string): boolean {
  if (!signatureHeader) return false;
  const stripped = stripSigPrefix(signatureHeader, ['sha256=']);
  return verifyHmacSha256Hex(rawBody, stripped, signingSecret);
}

export function classifyJiraEvent(payload: { webhookEvent?: string; issue_event_type_name?: string; issue?: Record<string, unknown> }): { class: EventClass; reason: string } {
  const evt = payload.webhookEvent ?? '';
  // Issue assigned / mentioned events → mention.
  if (evt === 'jira:issue_created') return { class: 'mention', reason: 'issue_created' };
  if (evt === 'jira:issue_updated' && payload.issue_event_type_name === 'issue_assigned') {
    return { class: 'mention', reason: 'issue_assigned' };
  }
  if (evt === 'comment_created') return { class: 'mention', reason: 'comment_created' };
  // Transitions → routine; only "closed" matters → threshold.
  if (evt === 'jira:issue_updated' && payload.issue_event_type_name === 'issue_closed') {
    return { class: 'threshold', reason: 'issue_closed' };
  }
  return { class: 'routine', reason: `unmapped:${evt}` };
}
