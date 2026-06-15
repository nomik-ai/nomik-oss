// WS-CONNECTORS Phase E — GitHub inbound webhook helpers.
//
// Signature header `X-Hub-Signature-256: sha256=<hex-hmac>` over the raw
// request body. Legacy `X-Hub-Signature` (SHA-1) is intentionally NOT
// supported — GitHub recommends sha256-only since 2020.

import { hmacSha256Hex, hmacEqualsHex } from '../../webhooks/hmac';
import type { EventClass } from '@nomik/platform/events';

export function verifyGithubSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  signingSecret: string,
): boolean {
  if (!signatureHeader || !signingSecret) return false;
  const prefix = 'sha256=';
  if (!signatureHeader.startsWith(prefix)) return false;
  const provided = signatureHeader.slice(prefix.length);
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const expected = hmacSha256Hex(signingSecret, body);
  return hmacEqualsHex(expected, provided);
}

/** Classify a GitHub webhook by `X-GitHub-Event` header value + payload.
 *  Mentions: PR review requested / issue assigned / comment @-mentions us.
 *  Thresholds: workflow failures / push to default branch / release published. */
export function classifyGithubEvent(eventName: string, payload?: Record<string, unknown>): { class: EventClass; reason: string; sourceEvent?: string } {
  const base = ((): { class: EventClass; reason: string } => {
    switch (eventName) {
      case 'pull_request': {
        const action = (payload as any)?.action;
        if (action === 'review_requested' || action === 'assigned') return { class: 'mention', reason: `pull_request.${action}` };
        if (action === 'opened') return { class: 'mention', reason: 'pull_request.opened' };
        return { class: 'routine', reason: `pull_request.${action ?? '?'}` };
      }
      case 'issues': {
        const action = (payload as any)?.action;
        if (action === 'assigned' || action === 'opened') return { class: 'mention', reason: `issues.${action}` };
        return { class: 'routine', reason: `issues.${action ?? '?'}` };
      }
      case 'issue_comment':
      case 'pull_request_review_comment':
        return { class: 'mention', reason: 'comment_event' };
      case 'workflow_run': {
        const conclusion = (payload as any)?.workflow_run?.conclusion;
        if (conclusion === 'failure' || conclusion === 'timed_out') return { class: 'threshold', reason: `workflow_run.${conclusion}` };
        return { class: 'routine', reason: `workflow_run.${conclusion ?? 'in_progress'}` };
      }
      case 'release': {
        const action = (payload as any)?.action;
        if (action === 'published') return { class: 'threshold', reason: 'release.published' };
        return { class: 'routine', reason: `release.${action ?? '?'}` };
      }
      case 'push': {
        const ref = (payload as any)?.ref;
        const defaultBranch = (payload as any)?.repository?.default_branch;
        if (ref === `refs/heads/${defaultBranch}`) return { class: 'threshold', reason: 'push_to_default_branch' };
        return { class: 'routine', reason: 'push' };
      }
      case 'deployment_status': {
        const state = (payload as any)?.deployment_status?.state;
        if (state === 'failure' || state === 'error') return { class: 'threshold', reason: `deployment.${state}` };
        return { class: 'routine', reason: `deployment.${state ?? '?'}` };
      }
      default:
        return { class: 'routine', reason: 'unmapped_event' };
    }
  })();
  // sourceEvent = the GitHub-native event identity ('pull_request.opened', 'push'),
  // following the `<event>.<action>` convention users target. Lets a workflow
  // trigger match the exact event regardless of the coarse routing class.
  const action = (payload as any)?.action;
  const sourceEvent = eventName
    ? (typeof action === 'string' && action ? `${eventName}.${action}` : eventName)
    : undefined;
  return sourceEvent ? { ...base, sourceEvent } : base;
}
