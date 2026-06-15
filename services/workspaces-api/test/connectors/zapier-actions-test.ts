#!/usr/bin/env tsx
// WS-CONNECTORS Phase C — Zapier action tests + inbound-webhook helpers.
//
// Actions tested via the __setZapierFetcher seam; webhook helpers tested
// against deterministic HMAC fixtures.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { __setZapierFetcher } from '../../src/modules/connectors/adapters/zapier/client';
import {
  zapierActions,
  sendToZapAction, listDestinationsAction,
} from '../../src/modules/connectors/adapters/zapier/actions';
import {
  verifyZapierSignature, getZapierSigningSecret, classifyZapierEvent,
} from '../../src/modules/connectors/adapters/zapier/webhook';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const ctxZapier = (destinations: any[] = [], signing_secret?: string): ConnectorActionContext => ({
  bindingId: 'b', workspaceId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  credential: { destinations, signing_secret },
});

// ── frozen-array ──────────────────────────────────────────────────────────

test('zapierActions: 2 actions in order (register/revoke dropped — they were operator-instruction stubs)', () => {
  assert.equal(zapierActions.length, 2);
  assert.deepEqual(zapierActions.map((a) => a.name),
    ['send_to_zap', 'list_destinations']);
});

// ── credential rejection ─────────────────────────────────────────────────

test('zapier: missing credential → throws', async () => {
  await assert.rejects(
    () => sendToZapAction.handler({ destination: 'https://hooks.zapier.com/hooks/catch/x', payload: {} }, { ...ctxZapier(), credential: null } as ConnectorActionContext),
    /missing credential/,
  );
});

// ── send_to_zap ──────────────────────────────────────────────────────────

test('send_to_zap: resolves destination id → URL from vault', async () => {
  let captured: { url?: string; body?: string } = {};
  __setZapierFetcher(async (url, init) => {
    captured.url = url;
    captured.body = init.body as string;
    return new Response(JSON.stringify({ status: 'success' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  try {
    const ctx = ctxZapier([{ id: 'sales-alerts', label: 'Sales Alerts', url: 'https://hooks.zapier.com/hooks/catch/1/abc' }]);
    const out = await sendToZapAction.handler({ destination: 'sales-alerts', payload: { event: 'deal_won' } }, ctx);
    assert.equal(captured.url, 'https://hooks.zapier.com/hooks/catch/1/abc');
    assert.equal(captured.body, JSON.stringify({ event: 'deal_won' }));
    const data = out.data as { success: boolean; destination_label: string | null };
    assert.equal(data.success, true);
    assert.equal(data.destination_label, 'Sales Alerts');
  } finally { __setZapierFetcher(null); }
});

test('send_to_zap: accepts a direct URL when id not registered', async () => {
  let captured = '';
  __setZapierFetcher(async (url) => {
    captured = url;
    return new Response('ok', { status: 200 });
  });
  try {
    await sendToZapAction.handler({
      destination: 'https://hooks.zapier.com/hooks/catch/2/xyz',
      payload: { ping: true },
    }, ctxZapier());
    assert.equal(captured, 'https://hooks.zapier.com/hooks/catch/2/xyz');
  } finally { __setZapierFetcher(null); }
});

test('send_to_zap: unknown id (not registered, not a URL) → throws', async () => {
  await assert.rejects(
    () => sendToZapAction.handler({ destination: 'unknown-id', payload: {} }, ctxZapier()),
    /no destination with id/,
  );
});

test('send_to_zap: HTTP 500 → throws with body', async () => {
  __setZapierFetcher(async () => new Response('zap broken', { status: 500 }));
  try {
    await assert.rejects(
      () => sendToZapAction.handler({
        destination: 'https://hooks.zapier.com/hooks/catch/1/x',
        payload: {},
      }, ctxZapier()),
      /HTTP 500.*zap broken/,
    );
  } finally { __setZapierFetcher(null); }
});

test('send_to_zap: never echoes the URL in the widget (URL is a secret)', async () => {
  __setZapierFetcher(async () => new Response('ok', { status: 200 }));
  try {
    const out = await sendToZapAction.handler({
      destination: 'https://hooks.zapier.com/hooks/catch/1/SECRET_TOKEN',
      payload: {},
    }, ctxZapier());
    const widget = JSON.stringify(out.widget);
    assert.equal(widget.includes('SECRET_TOKEN'), false, 'widget must not echo the URL secret');
  } finally { __setZapierFetcher(null); }
});

// ── list_destinations ────────────────────────────────────────────────────

test('list_destinations: masks URLs in output', async () => {
  const ctx = ctxZapier([
    { id: 'a', label: 'A', url: 'https://hooks.zapier.com/hooks/catch/1/SECRET_ALPHA' },
    { id: 'b', label: 'B', url: 'https://hooks.zapier.com/hooks/catch/2/SECRET_BETA' },
  ]);
  const out = await listDestinationsAction.handler({}, ctx);
  const text = JSON.stringify(out.data);
  assert.equal(text.includes('SECRET_ALPHA'), false);
  assert.equal(text.includes('SECRET_BETA'), false);
  const data = out.data as { count: number; destinations: Array<{ id: string; label: string; url_preview: string }> };
  assert.equal(data.count, 2);
  assert.match(data.destinations[0].url_preview, /^hooks\.zapier\.com/);
});

// ── webhook signature verifier ───────────────────────────────────────────

test('verifyZapierSignature: happy path matches HMAC-SHA256(t.body)', () => {
  const secret = 'shh-its-secret';
  const body = JSON.stringify({ event: 'created' });
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  const ok = verifyZapierSignature(body, `t=${t},v1=${hmac}`, secret, { now: () => 1700000000 * 1000 });
  assert.equal(ok, true);
});

test('verifyZapierSignature: rejects a tampered body', () => {
  const secret = 'shh';
  const body = JSON.stringify({ event: 'created' });
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  // Use the legitimate signature but flip a body byte.
  const tampered = JSON.stringify({ event: 'deleted' });
  const ok = verifyZapierSignature(tampered, `t=${t},v1=${hmac}`, secret, { now: () => 1700000000 * 1000 });
  assert.equal(ok, false);
});

test('verifyZapierSignature: rejects stale (>5min) timestamps', () => {
  const secret = 'shh';
  const body = '{}';
  const t = '1700000000';
  const hmac = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  // now is 10 minutes after t → fail.
  const ok = verifyZapierSignature(body, `t=${t},v1=${hmac}`, secret, { now: () => (1700000000 + 600) * 1000 });
  assert.equal(ok, false);
});

test('verifyZapierSignature: malformed header returns false (no throw)', () => {
  assert.equal(verifyZapierSignature('{}', '', 'k', { now: () => 1700000000 * 1000 }), false);
  assert.equal(verifyZapierSignature('{}', 'garbage', 'k', { now: () => 1700000000 * 1000 }), false);
  assert.equal(verifyZapierSignature('{}', 't=abc,v1=xx', 'k', { now: () => 1700000000 * 1000 }), false);
});

test('getZapierSigningSecret: pulls from credential or returns null', () => {
  assert.equal(getZapierSigningSecret({ destinations: [], signing_secret: 'k' }), 'k');
  assert.equal(getZapierSigningSecret({ destinations: [] }), null);
  assert.equal(getZapierSigningSecret(null), null);
});

test('classifyZapierEvent: explicit nomik_event_class wins', () => {
  assert.equal(classifyZapierEvent({ nomik_event_class: 'threshold' }).class, 'threshold');
  assert.equal(classifyZapierEvent({ nomik_event_class: 'approval' }).class, 'approval');
});

test('classifyZapierEvent: mention heuristic', () => {
  assert.equal(classifyZapierEvent({ mention: '@alice' }).class, 'mention');
  assert.equal(classifyZapierEvent({ mentioned_user: 'bob' }).class, 'mention');
});

test('classifyZapierEvent: approval flag', () => {
  assert.equal(classifyZapierEvent({ approval_required: true }).class, 'approval');
});

test('classifyZapierEvent: default routine', () => {
  assert.equal(classifyZapierEvent({ foo: 'bar' }).class, 'routine');
});
