#!/usr/bin/env tsx
// WS-CONNECTORS Phase E — verifier + classifier tests for ALL 28
// inbound-capable kinds + dispatcher round-trips. Single unit-test
// source (no peer `webhooks-all-test.ts` — they were consolidated).
//
// Each kind suite covers:
//   - happy-path signature verification
//   - representative tampered/stale/missing-header rejections
//   - classifier maps representative events to the right EventClass
//
// The dispatcher block at the bottom asserts every registered kind has
// both `verify` + `classify` exported through the central registry.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';

import { verifyStripeSignature, classifyStripeEvent } from '../../src/modules/connectors/adapters/stripe/webhook';
import { verifyGithubSignature, classifyGithubEvent } from '../../src/modules/connectors/adapters/github/webhook';
import { verifySlackSignature, classifySlackEvent } from '../../src/modules/connectors/adapters/slack/webhook';
import { verifyLemonSqueezySignature, classifyLemonSqueezyEvent } from '../../src/modules/connectors/adapters/lemon_squeezy/webhook';
import { verifyPaddleSignature, classifyPaddleEvent } from '../../src/modules/connectors/adapters/paddle/webhook';
import { verifyGocardlessSignature, classifyGocardlessEvent } from '../../src/modules/connectors/adapters/gocardless/webhook';
import { verifyHubspotSignature, classifyHubspotEvent } from '../../src/modules/connectors/adapters/hubspot/webhook';
import { verifyNotionSignature, classifyNotionEvent } from '../../src/modules/connectors/adapters/notion/webhook';
import { verifyLinearSignature, classifyLinearEvent } from '../../src/modules/connectors/adapters/linear/webhook';
import { classifyGoogleWorkspaceEvent } from '../../src/modules/connectors/adapters/google_workspace/webhook';
import { verifySalesforceSignature, classifySalesforceEvent } from '../../src/modules/connectors/adapters/salesforce/webhook';
import { verifyJiraSignature, classifyJiraEvent } from '../../src/modules/connectors/adapters/jira/webhook';
import { verifyIntercomSignature, classifyIntercomEvent } from '../../src/modules/connectors/adapters/intercom/webhook';
import { verifyZendeskSignature, classifyZendeskEvent } from '../../src/modules/connectors/adapters/zendesk/webhook';
import { verifyTwilioSignature, classifyTwilioEvent } from '../../src/modules/connectors/adapters/twilio/webhook';
import { verifyWhatsappSignature, classifyWhatsappEvent } from '../../src/modules/connectors/adapters/whatsapp/webhook';
import { verifyCloudflareSignature, classifyCloudflareEvent } from '../../src/modules/connectors/adapters/cloudflare/webhook';
import { verifyMercurySignature, classifyMercuryEvent } from '../../src/modules/connectors/adapters/mercury/webhook';
import { verifyBrexSignature, classifyBrexEvent } from '../../src/modules/connectors/adapters/brex/webhook';
import { verifyRampSignature, classifyRampEvent } from '../../src/modules/connectors/adapters/ramp/webhook';
import { verifyWiseSignature, classifyWiseEvent } from '../../src/modules/connectors/adapters/wise/webhook';
import { verifyRevolutSignature, classifyRevolutEvent } from '../../src/modules/connectors/adapters/revolut/webhook';
import { classifyPlaidEvent } from '../../src/modules/connectors/adapters/plaid/webhook';
import { verifySupabaseSignature, classifySupabaseEvent } from '../../src/modules/connectors/adapters/supabase/webhook';
import { verifyAirtableSignature, classifyAirtableEvent } from '../../src/modules/connectors/adapters/airtable/webhook';
import { verifyQontoSignature, classifyQontoEvent } from '../../src/modules/connectors/adapters/qonto/webhook';

import { getWebhookHandlers, listInboundCapableKinds } from '../../src/modules/connectors/webhooks/dispatcher';

// ── Stripe ────────────────────────────────────────────────────────────────

test('verifyStripeSignature: happy path with t=…,v1=…', () => {
  const secret = 'whsec_test';
  const body = JSON.stringify({ id: 'evt_x' });
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${hmac}`, secret, { now: () => 1700000000 * 1000 }), true);
});

test('verifyStripeSignature: tampered body → false', () => {
  const secret = 'whsec_test';
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.{"id":"evt_a"}`).digest('hex');
  assert.equal(verifyStripeSignature('{"id":"evt_b"}', `t=${t},v1=${hmac}`, secret, { now: () => 1700000000 * 1000 }), false);
});

test('verifyStripeSignature: stale (>5min) timestamp → false', () => {
  const secret = 'whsec_test';
  const body = '{}';
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  assert.equal(verifyStripeSignature(body, `t=${t},v1=${hmac}`, secret, { now: () => (1700000000 + 600) * 1000 }), false);
});

test('verifyStripeSignature: malformed header → false (no throw)', () => {
  assert.equal(verifyStripeSignature('{}', '', 'k', { now: () => 1700000000 * 1000 }), false);
  assert.equal(verifyStripeSignature('{}', 'garbage', 'k', { now: () => 1700000000 * 1000 }), false);
  assert.equal(verifyStripeSignature('{}', 't=abc,v1=xx', 'k', { now: () => 1700000000 * 1000 }), false);
});

test('classifyStripeEvent: revenue → threshold; dunning → threshold; dispute → approval', () => {
  assert.equal(classifyStripeEvent('charge.succeeded').class, 'threshold');
  assert.equal(classifyStripeEvent('invoice.paid').class, 'threshold');
  assert.equal(classifyStripeEvent('invoice.payment_failed').class, 'threshold');
  assert.equal(classifyStripeEvent('customer.subscription.deleted').class, 'threshold');
  assert.equal(classifyStripeEvent('charge.dispute.created').class, 'approval');
  assert.equal(classifyStripeEvent('radar.early_fraud_warning.created').class, 'approval');
  assert.equal(classifyStripeEvent('foo.bar').class, 'routine');
});

// ── GitHub ────────────────────────────────────────────────────────────────

test('verifyGithubSignature: happy path with sha256= prefix', () => {
  const secret = 'webhook_secret';
  const body = '{"action":"opened"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyGithubSignature(body, `sha256=${hmac}`, secret), true);
});

test('verifyGithubSignature: missing prefix OR tampered → false', () => {
  const secret = 'webhook_secret';
  const hmac1 = createHmac('sha256', secret).update('{}').digest('hex');
  assert.equal(verifyGithubSignature('{}', hmac1, secret), false); // no `sha256=` prefix
  const hmac2 = createHmac('sha256', secret).update('{"a":1}').digest('hex');
  assert.equal(verifyGithubSignature('{"a":2}', `sha256=${hmac2}`, secret), false);
});

test('classifyGithubEvent: mention/threshold/routine mapping', () => {
  assert.equal(classifyGithubEvent('pull_request', { action: 'review_requested' }).class, 'mention');
  assert.equal(classifyGithubEvent('pull_request', { action: 'opened' }).class, 'mention');
  assert.equal(classifyGithubEvent('workflow_run', { workflow_run: { conclusion: 'failure' } }).class, 'threshold');
  assert.equal(classifyGithubEvent('workflow_run', { workflow_run: { conclusion: 'success' } }).class, 'routine');
  assert.equal(classifyGithubEvent('push', { ref: 'refs/heads/main', repository: { default_branch: 'main' } }).class, 'threshold');
  assert.equal(classifyGithubEvent('push', { ref: 'refs/heads/feature', repository: { default_branch: 'main' } }).class, 'routine');
  assert.equal(classifyGithubEvent('release', { action: 'published' }).class, 'threshold');
  assert.equal(classifyGithubEvent('release', { action: 'created' }).class, 'routine');
  assert.equal(classifyGithubEvent('issue_comment', {}).class, 'mention');
});

// ── Slack ─────────────────────────────────────────────────────────────────

test('verifySlackSignature: happy path with v0= prefix + timestamp', () => {
  const secret = 'slack_signing_secret';
  const body = JSON.stringify({ event: { type: 'app_mention' } });
  const ts = '1700000000';
  const hmac = createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  assert.equal(verifySlackSignature(body, `v0=${hmac}`, ts, secret, { now: () => 1700000000 * 1000 }), true);
});

test('verifySlackSignature: stale timestamp → false', () => {
  const secret = 'slack_signing_secret';
  const ts = '1700000000';
  const hmac = createHmac('sha256', secret).update(`v0:${ts}:{}`).digest('hex');
  assert.equal(verifySlackSignature('{}', `v0=${hmac}`, ts, secret, { now: () => (1700000000 + 400) * 1000 }), false);
});

test('classifySlackEvent: url_verification/app_mention/DM/channel mapping', () => {
  assert.equal(classifySlackEvent({ type: 'url_verification' }).class, 'routine');
  assert.equal(classifySlackEvent({ event: { type: 'app_mention' } }).class, 'mention');
  assert.equal(classifySlackEvent({ event: { type: 'message', channel_type: 'im' } }).class, 'mention');
  assert.equal(classifySlackEvent({ event: { type: 'message', channel_type: 'channel' } }).class, 'routine');
});

// ── Lemon Squeezy ─────────────────────────────────────────────────────────

test('verifyLemonSqueezySignature: HMAC-SHA256 of rawBody; tampered → false', () => {
  const secret = 'ls_secret';
  const body = JSON.stringify({ meta: { event_name: 'order_created' } });
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyLemonSqueezySignature(body, hmac, secret), true);
  const hmac2 = createHmac('sha256', secret).update('{"a":1}').digest('hex');
  assert.equal(verifyLemonSqueezySignature('{"a":2}', hmac2, secret), false);
});

test('classifyLemonSqueezyEvent: revenue + churn → threshold; license → routine', () => {
  assert.equal(classifyLemonSqueezyEvent('order_created').class, 'threshold');
  assert.equal(classifyLemonSqueezyEvent('subscription_cancelled').class, 'threshold');
  assert.equal(classifyLemonSqueezyEvent('license_key_created').class, 'routine');
});

// ── Paddle ────────────────────────────────────────────────────────────────

test('verifyPaddleSignature: ts=…;h1=… (semicolon delim) + stale rejected', () => {
  const secret = 'pdl_notif_secret';
  const body = JSON.stringify({ event_type: 'transaction.completed' });
  const ts = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${ts}:${body}`).digest('hex');
  assert.equal(verifyPaddleSignature(body, `ts=${ts};h1=${hmac}`, secret, { now: () => 1700000000 * 1000 }), true);
  // Tampered body
  const hmac2 = createHmac('sha256', secret).update(`${ts}:{"a":1}`).digest('hex');
  assert.equal(verifyPaddleSignature('{"a":2}', `ts=${ts};h1=${hmac2}`, secret, { now: () => 1700000000 * 1000 }), false);
  // Stale
  const hmac3 = createHmac('sha256', secret).update(`${ts}:{}`).digest('hex');
  assert.equal(verifyPaddleSignature('{}', `ts=${ts};h1=${hmac3}`, secret, { now: () => (1700000000 + 400) * 1000 }), false);
});

test('classifyPaddleEvent: transaction.completed + past_due → threshold; paused → routine', () => {
  assert.equal(classifyPaddleEvent('transaction.completed').class, 'threshold');
  assert.equal(classifyPaddleEvent('subscription.activated').class, 'threshold');
  assert.equal(classifyPaddleEvent('subscription.past_due').class, 'threshold');
  assert.equal(classifyPaddleEvent('subscription.paused').class, 'routine');
});

// ── GoCardless ────────────────────────────────────────────────────────────

test('verifyGocardlessSignature: HMAC-SHA256 of rawBody', () => {
  const secret = 'gc_webhook_secret';
  const body = JSON.stringify({ events: [{ resource_type: 'payments', action: 'paid_out' }] });
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyGocardlessSignature(body, hmac, secret), true);
});

test('classifyGocardlessEvent: money-movers → threshold; unmapped → routine', () => {
  assert.equal(classifyGocardlessEvent({ resource_type: 'payments', action: 'paid_out' }).class, 'threshold');
  assert.equal(classifyGocardlessEvent({ resource_type: 'payments', action: 'failed' }).class, 'threshold');
  assert.equal(classifyGocardlessEvent({ resource_type: 'mandates', action: 'cancelled' }).class, 'threshold');
  assert.equal(classifyGocardlessEvent({ resource_type: 'subscriptions', action: 'cancelled' }).class, 'threshold');
  assert.equal(classifyGocardlessEvent({ resource_type: 'instalment_schedules', action: 'created' }).class, 'routine');
});

// ── HubSpot ───────────────────────────────────────────────────────────────

test('hubspot: HMAC-SHA256(secret, METHOD+URI+BODY+TS) base64 + 5min replay', () => {
  const secret = 'cs_xxx';
  const body = '{"event":"x"}';
  const ts = '1700000000000';
  const expected = createHmac('sha256', secret).update(`POST/v1/webhooks/hubspot${body}${ts}`).digest('base64');
  const ok = verifyHubspotSignature(body, expected, ts, 'POST', '/v1/webhooks/hubspot', secret, { now: () => 1700000000 * 1000 });
  assert.equal(ok, true);
});

test('hubspot: tampered body → false', () => {
  const secret = 'cs_xxx';
  const ts = '1700000000000';
  const expected = createHmac('sha256', secret).update(`POST/${'x'}${'{}'}${ts}`).digest('base64');
  assert.equal(verifyHubspotSignature('{"a":1}', expected, ts, 'POST', '/x', secret, { now: () => 1700000000 * 1000 }), false);
});

test('hubspot.classify: deal stage change → threshold', () => {
  assert.equal(classifyHubspotEvent({ subscriptionType: 'deal.propertyChange', propertyName: 'dealstage' }).class, 'threshold');
  assert.equal(classifyHubspotEvent({ subscriptionType: 'contact.creation' }).class, 'mention');
});

// ── Notion ────────────────────────────────────────────────────────────────

test('notion: HMAC-SHA256 hex of rawBody', () => {
  const secret = 'notion_secret';
  const body = '{"type":"comment.created"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyNotionSignature(body, hmac, secret), true);
});

test('notion.classify: comment → mention', () => {
  assert.equal(classifyNotionEvent({ type: 'comment.created' }).class, 'mention');
  assert.equal(classifyNotionEvent({ type: 'page.deleted' }).class, 'threshold');
});

// ── Linear ────────────────────────────────────────────────────────────────

test('linear: HMAC-SHA256 hex of rawBody', () => {
  const secret = 'linear_secret';
  const body = '{"type":"Issue"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyLinearSignature(body, hmac, secret), true);
});

test('linear.classify: issue.create → mention', () => {
  assert.equal(classifyLinearEvent({ type: 'Issue', action: 'create' }).class, 'mention');
  assert.equal(classifyLinearEvent({ type: 'Project', action: 'update', data: { state: 'completed' } }).class, 'threshold');
});

// ── Google Workspace ──────────────────────────────────────────────────────
// verifyGoogleWorkspaceSignature now does REAL async RS256 verification
// against Google's JWKS — the decode-only contract these unsigned-fixture
// subtests exercised is retired. Full coverage (signed tokens, audience,
// expiry, key rotation) lives in test:connectors:jwks-verifiers.

test('google_workspace.classify: gmail historyId → mention', () => {
  assert.equal(classifyGoogleWorkspaceEvent({ emailAddress: 'a@b.com', historyId: '42' }).class, 'mention');
  assert.equal(classifyGoogleWorkspaceEvent({ resourceState: 'exists' }).class, 'routine');
});

// ── Salesforce ────────────────────────────────────────────────────────────

test('salesforce: HMAC-SHA256 hex of rawBody', () => {
  const secret = 'sf_secret';
  const body = '{"sobjectType":"Opportunity"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifySalesforceSignature(body, hmac, secret), true);
});

test('salesforce.classify: opportunity closed-won → threshold', () => {
  assert.equal(classifySalesforceEvent({ sobjectType: 'Opportunity', fields: { StageName: 'Closed Won' } }).class, 'threshold');
  assert.equal(classifySalesforceEvent({ sobjectType: 'Lead', changeType: 'CREATE' }).class, 'mention');
});

// ── Jira ──────────────────────────────────────────────────────────────────

test('jira: accepts sha256= prefixed signature', () => {
  const secret = 'jira_secret';
  const body = '{"webhookEvent":"jira:issue_created"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyJiraSignature(body, `sha256=${hmac}`, secret), true);
});

test('jira.classify: issue_assigned → mention', () => {
  assert.equal(classifyJiraEvent({ webhookEvent: 'jira:issue_created' }).class, 'mention');
  assert.equal(classifyJiraEvent({ webhookEvent: 'jira:issue_updated', issue_event_type_name: 'issue_assigned' }).class, 'mention');
  assert.equal(classifyJiraEvent({ webhookEvent: 'jira:issue_updated', issue_event_type_name: 'issue_closed' }).class, 'threshold');
});

// ── Intercom ──────────────────────────────────────────────────────────────

test('intercom: HMAC-SHA1 hex with sha1= prefix', () => {
  const secret = 'intercom_secret';
  const body = '{"topic":"conversation.user.created"}';
  const hmac = createHmac('sha1', secret).update(body).digest('hex');
  assert.equal(verifyIntercomSignature(body, `sha1=${hmac}`, secret), true);
});

test('intercom.classify: user.replied → mention', () => {
  assert.equal(classifyIntercomEvent({ topic: 'conversation.user.replied' }).class, 'mention');
});

// ── Zendesk ───────────────────────────────────────────────────────────────

test('zendesk: HMAC-SHA256 base64 of timestamp+body', () => {
  const secret = 'zd_secret';
  const body = '{"type":"zen:event-type:ticket.created"}';
  const ts = new Date(1700000000 * 1000).toISOString();
  const expected = createHmac('sha256', secret).update(ts + body).digest('base64');
  assert.equal(verifyZendeskSignature(body, expected, ts, secret, { now: () => 1700000000 * 1000 }), true);
});

test('zendesk.classify: urgent priority → threshold', () => {
  assert.equal(classifyZendeskEvent({ type: 'zen:event-type:ticket.priority_changed', detail: { priority: 'urgent' } }).class, 'threshold');
  assert.equal(classifyZendeskEvent({ type: 'zen:event-type:ticket.created' }).class, 'mention');
});

// ── Twilio ────────────────────────────────────────────────────────────────

test('twilio: HMAC-SHA1 base64 of url+sortedParams', () => {
  const authToken = 'twilio_token';
  const url = 'https://api.example.com/webhooks/twilio';
  const params = { From: '+15551234567', To: '+15559999999', Body: 'hello' };
  // Sorted: Body, From, To
  const message = url + 'Body' + 'hello' + 'From' + '+15551234567' + 'To' + '+15559999999';
  const sig = createHmac('sha1', authToken).update(message).digest('base64');
  assert.equal(verifyTwilioSignature(url, params, sig, authToken), true);
});

test('twilio.classify: inbound SMS body → mention', () => {
  assert.equal(classifyTwilioEvent({ Body: 'hi there' }).class, 'mention');
  assert.equal(classifyTwilioEvent({ MessageStatus: 'failed' }).class, 'threshold');
});

// ── WhatsApp ──────────────────────────────────────────────────────────────

test('whatsapp: sha256= prefix HMAC-SHA256(app_secret, rawBody)', () => {
  const secret = 'app_secret';
  const body = '{"entry":[{"changes":[{"field":"messages","value":{"messages":[{"type":"text"}]}}]}]}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyWhatsappSignature(body, `sha256=${hmac}`, secret), true);
});

test('whatsapp.classify: inbound message → mention; failed status → threshold', () => {
  assert.equal(classifyWhatsappEvent({ entry: [{ changes: [{ field: 'messages', value: { messages: [{ type: 'text' }] } }] }] }).class, 'mention');
  assert.equal(classifyWhatsappEvent({ entry: [{ changes: [{ field: 'messages', value: { statuses: [{ status: 'failed' }] } }] }] }).class, 'threshold');
});

test('whatsapp.classify: delivery statuses → routine.delivery.<status>', () => {
  const r = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'messages', value: { statuses: [{ status: 'delivered' }] } }] }] });
  assert.equal(r.class, 'routine');
  assert.equal(r.reason, 'delivery.delivered');
});

test('whatsapp.classify: template APPROVED → routine; REJECTED → threshold', () => {
  const ok = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'message_template_status_update', value: { event: 'APPROVED' } }] }] });
  assert.equal(ok.class, 'routine');
  assert.equal(ok.reason, 'template_approved');
  const bad = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'message_template_status_update', value: { event: 'REJECTED' } }] }] });
  assert.equal(bad.class, 'threshold');
  assert.equal(bad.reason, 'template_rejected');
});

test('whatsapp.classify: account_alerts + phone_number_quality_update → threshold', () => {
  const a = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'account_alerts', value: {} }] }] });
  assert.equal(a.class, 'threshold');
  assert.equal(a.reason, 'account.account_alerts');
  const q = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'phone_number_quality_update', value: {} }] }] });
  assert.equal(q.class, 'threshold');
  assert.equal(q.reason, 'account.phone_number_quality_update');
});

test('whatsapp.classify: unknown field surfaces in reason (no silent loss)', () => {
  const r = classifyWhatsappEvent({ entry: [{ changes: [{ field: 'message_echoes', value: {} }] }] });
  assert.equal(r.class, 'routine');
  assert.equal(r.reason, 'unmapped.message_echoes');
});

// ── Cloudflare ────────────────────────────────────────────────────────────

test('cloudflare: HMAC-SHA256 hex (preferred)', () => {
  const secret = 'cf_secret';
  const body = '{"alert_type":"workers_alert"}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyCloudflareSignature(body, hmac, undefined, secret), true);
});

test('cloudflare: shared-secret fallback via Cf-Webhook-Auth', () => {
  assert.equal(verifyCloudflareSignature('{}', undefined, 'shared_secret', 'shared_secret'), true);
  assert.equal(verifyCloudflareSignature('{}', undefined, 'wrong', 'shared_secret'), false);
});

test('cloudflare.classify: ddos / origin alert → threshold', () => {
  assert.equal(classifyCloudflareEvent({ alert_type: 'ddos_attack_l7' }).class, 'threshold');
  assert.equal(classifyCloudflareEvent({ alert_type: 'workers_alert', status: 'failure' }).class, 'threshold');
});

// ── Mercury ───────────────────────────────────────────────────────────────

test('mercury: HMAC-SHA256 hex', () => {
  const secret = 'merc_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyMercurySignature(body, hmac, secret), true);
});

test('mercury.classify: transaction.failed → threshold', () => {
  assert.equal(classifyMercuryEvent({ event: 'transaction.created', data: { status: 'failed' } }).class, 'threshold');
  assert.equal(classifyMercuryEvent({ event: 'transaction.created', data: { status: 'sent' } }).class, 'threshold');
});

// ── Brex ──────────────────────────────────────────────────────────────────

test('brex: HMAC-SHA256 hex', () => {
  const secret = 'brex_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyBrexSignature(body, hmac, secret), true);
});

test('brex.classify: TRANSACTION_CREATED → threshold; REIMBURSEMENT_SUBMITTED → approval', () => {
  assert.equal(classifyBrexEvent({ event: 'TRANSACTION_CREATED', data: { amount: { amount: 1000 } } }).class, 'threshold');
  assert.equal(classifyBrexEvent({ event: 'REIMBURSEMENT_SUBMITTED' }).class, 'approval');
  assert.equal(classifyBrexEvent({ event: 'CARD_FROZEN' }).class, 'threshold');
});

// ── Ramp ──────────────────────────────────────────────────────────────────

test('ramp: HMAC-SHA256 hex', () => {
  const secret = 'ramp_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyRampSignature(body, hmac, secret), true);
});

test('ramp.classify: bill.payment_completed → threshold', () => {
  assert.equal(classifyRampEvent({ event_type: 'bill.payment_completed' }).class, 'threshold');
  assert.equal(classifyRampEvent({ event_type: 'reimbursement.submitted' }).class, 'approval');
});

// ── Wise ──────────────────────────────────────────────────────────────────

test('wise: HMAC-SHA256 base64', () => {
  const secret = 'wise_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('base64');
  assert.equal(verifyWiseSignature(body, hmac, secret), true);
});

test('wise.classify: outgoing_payment_sent → threshold', () => {
  assert.equal(classifyWiseEvent({ event_type: 'transfers#state-change', data: { current_state: 'outgoing_payment_sent' } }).class, 'threshold');
  assert.equal(classifyWiseEvent({ event_type: 'balances#credit' }).class, 'threshold');
});

// ── Revolut ───────────────────────────────────────────────────────────────

test('revolut: v1=<hex> HMAC-SHA256(secret, ts+. +body) — ts in millis per Revolut docs', () => {
  const secret = 'rev_secret';
  const body = '{}';
  const tsMs = '1700000000000'; // Revolut sends millis
  const hmac = createHmac('sha256', secret).update(`${tsMs}.${body}`).digest('hex');
  assert.equal(verifyRevolutSignature(body, `v1=${hmac}`, tsMs, secret, { now: () => 1700000000 * 1000 }), true);
});

test('revolut.classify: TransactionCreated → threshold', () => {
  assert.equal(classifyRevolutEvent({ event: 'TransactionCreated' }).class, 'threshold');
  assert.equal(classifyRevolutEvent({ event: 'TransactionStateChanged', data: { new_state: 'failed' } }).class, 'threshold');
});

// ── Plaid ─────────────────────────────────────────────────────────────────
// verifyPlaidSignature now does REAL async ES256 verification against
// Plaid's per-item JWKS — the decode-only body-hash contract these
// unsigned-fixture subtests exercised is retired. Full coverage lives in
// test:connectors:jwks-verifiers.

test('plaid.classify: TRANSACTIONS.SYNC_UPDATES_AVAILABLE → routine', () => {
  assert.equal(classifyPlaidEvent({ webhook_type: 'TRANSACTIONS', webhook_code: 'SYNC_UPDATES_AVAILABLE' }).class, 'routine');
  assert.equal(classifyPlaidEvent({ webhook_type: 'ITEM', webhook_code: 'ERROR' }).class, 'threshold');
  assert.equal(classifyPlaidEvent({ webhook_type: 'ITEM', webhook_code: 'PENDING_EXPIRATION' }).class, 'threshold');
});

// ── Supabase ──────────────────────────────────────────────────────────────

test('supabase: HMAC-SHA256 hex via X-Webhook-Signature', () => {
  const secret = 'sb_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifySupabaseSignature(body, hmac, undefined, secret), true);
});

test('supabase: Authorization bearer fallback', () => {
  assert.equal(verifySupabaseSignature('{}', undefined, 'Bearer my_secret', 'my_secret'), true);
  assert.equal(verifySupabaseSignature('{}', undefined, 'Bearer wrong', 'my_secret'), false);
});

test('supabase.classify: INSERT → mention; DELETE → threshold', () => {
  assert.equal(classifySupabaseEvent({ type: 'INSERT', table: 'users' }).class, 'mention');
  assert.equal(classifySupabaseEvent({ type: 'DELETE', table: 'users' }).class, 'threshold');
});

// ── Airtable ──────────────────────────────────────────────────────────────

test('airtable: HMAC-SHA256 base64 of rawBody', () => {
  const secret = 'airtable_mac_secret';
  const body = '{}';
  const hmac = createHmac('sha256', secret).update(body).digest('base64');
  assert.equal(verifyAirtableSignature(body, hmac, secret), true);
});

test('airtable.classify: user-edit source=client → mention', () => {
  assert.equal(classifyAirtableEvent({ payloads: [{ actionMetadata: { source: 'client' } }] }).class, 'mention');
  assert.equal(classifyAirtableEvent({ payloads: [{ actionMetadata: { source: 'formAdd' } }] }).class, 'routine');
});

// ── Qonto (stub — no inbound surface) ─────────────────────────────────────

test('qonto: verify always returns false (no public webhook surface)', () => {
  assert.equal(verifyQontoSignature('{}', 'anything', 'secret'), false);
});

test('qonto.classify: always routine', () => {
  const r = classifyQontoEvent({});
  assert.equal(r.class, 'routine');
  assert.equal(r.reason, 'qonto_inbound_not_supported');
});

// ── Dispatcher ────────────────────────────────────────────────────────────

test('dispatcher: getWebhookHandlers returns verify+classify for every registered kind', () => {
  const kinds = listInboundCapableKinds();
  // Every connector except the 4 LLMs (anthropic/openai/google/deepseek — they
  // don't have inbound webhooks; the cost_card surface reads our own NATS).
  // +1 for WS5 livekit_voice (LiveKit-signed room/participant webhooks).
  assert.equal(kinds.length, 29);
  for (const kind of kinds) {
    const h = getWebhookHandlers(kind);
    assert.ok(h, `${kind} missing dispatcher entry`);
    assert.equal(typeof h.verify, 'function');
    assert.equal(typeof h.classify, 'function');
  }
});

test('dispatcher: stripe entry round-trips through VerifyContext', () => {
  const secret = 'whsec_x';
  const body = '{"type":"charge.succeeded"}';
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const handlers = getWebhookHandlers('stripe')!;
  const ok = handlers.verify(secret, {
    rawBody: body,
    headers: { 'stripe-signature': `t=${t},v1=${hmac}` },
    now: () => 1700000000 * 1000,
  });
  assert.equal(ok, true);
  const cls = handlers.classify({ payload: { type: 'charge.succeeded' }, headers: {} });
  assert.equal(cls.class, 'threshold');
});

test('dispatcher: twilio entry uses formParams + fullUrl', () => {
  const authToken = 'token_x';
  const url = 'https://x/twilio';
  const params = { Body: 'hi', From: '+1' };
  const msg = url + 'Body' + 'hi' + 'From' + '+1';
  const sig = createHmac('sha1', authToken).update(msg).digest('base64');
  const handlers = getWebhookHandlers('twilio')!;
  assert.equal(handlers.verify(authToken, {
    rawBody: '', headers: { 'x-twilio-signature': sig },
    fullUrl: url, formParams: params,
  }), true);
});
