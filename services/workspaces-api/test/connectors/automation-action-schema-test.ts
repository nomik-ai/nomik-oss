#!/usr/bin/env tsx
// WS-CONNECTORS Phase E (C2) — AutomationActionSchema discriminator gate.
//
// Locks the 5-variant discriminator + per-variant required fields.
// Catches: silent drift in routing-target field names (D-PE-7 keeps
// targets IN the discriminator body, not in row columns), accidental
// addition of optional fields that erase the strict() guard, invalid
// variants slipping through `z.discriminatedUnion`.
//
// Pure zod — no DB / NATS / HTTP needed. ~40 LOC + assertions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AutomationActionSchema } from '../../src/modules/connectors/types';

test('emit.event — accepts default body, parses unchanged', () => {
  const r = AutomationActionSchema.safeParse({ type: 'emit.event', body: { x: 1 } });
  assert.equal(r.success, true);
  if (r.success) assert.deepEqual(r.data, { type: 'emit.event', body: { x: 1 } });
});

test('emit.event — body defaults to {}', () => {
  const r = AutomationActionSchema.safeParse({ type: 'emit.event' });
  assert.equal(r.success, true);
  if (r.success) assert.deepEqual((r.data as { body: unknown }).body, {});
});

test('connector.action — requires kind + actionName', () => {
  const ok = AutomationActionSchema.safeParse({
    type: 'connector.action',
    kind: 'slack',
    actionName: 'post_message',
  });
  assert.equal(ok.success, true);

  const missingActionName = AutomationActionSchema.safeParse({
    type: 'connector.action',
    kind: 'slack',
  });
  assert.equal(missingActionName.success, false);

  const missingKind = AutomationActionSchema.safeParse({
    type: 'connector.action',
    actionName: 'post_message',
  });
  assert.equal(missingKind.success, false);
});

test('connector.action — rejects unknown kind', () => {
  const r = AutomationActionSchema.safeParse({
    type: 'connector.action',
    kind: 'not-a-real-kind',
    actionName: 'foo',
  });
  assert.equal(r.success, false);
});

test('widget.render — requires channel_id + blocks (min 1)', () => {
  const ok = AutomationActionSchema.safeParse({
    type: 'widget.render',
    channel_id: 'general',
    blocks: [{ type: 'header', text: 'New charge' }],
  });
  assert.equal(ok.success, true);

  const emptyBlocks = AutomationActionSchema.safeParse({
    type: 'widget.render',
    channel_id: 'general',
    blocks: [],
  });
  assert.equal(emptyBlocks.success, false);

  const missingChannel = AutomationActionSchema.safeParse({
    type: 'widget.render',
    blocks: [{ type: 'header' }],
  });
  assert.equal(missingChannel.success, false);
});

test('widget.render — rejects empty channel_id', () => {
  const r = AutomationActionSchema.safeParse({
    type: 'widget.render',
    channel_id: '',
    blocks: [{}],
  });
  assert.equal(r.success, false);
});

test('mention.agent — requires agent_id (uuid) + text (1-2000 chars)', () => {
  const ok = AutomationActionSchema.safeParse({
    type: 'mention.agent',
    agent_id: '11111111-1111-4111-8111-111111111111',
    text: 'PR #42 needs review',
  });
  assert.equal(ok.success, true);

  const nonUuid = AutomationActionSchema.safeParse({
    type: 'mention.agent',
    agent_id: 'not-a-uuid',
    text: 'review',
  });
  assert.equal(nonUuid.success, false);

  const empty = AutomationActionSchema.safeParse({
    type: 'mention.agent',
    agent_id: '11111111-1111-4111-8111-111111111111',
    text: '',
  });
  assert.equal(empty.success, false);

  const tooLong = AutomationActionSchema.safeParse({
    type: 'mention.agent',
    agent_id: '11111111-1111-4111-8111-111111111111',
    text: 'x'.repeat(2001),
  });
  assert.equal(tooLong.success, false);
});

test('send.notification — requires channels (min 1) + template_key', () => {
  const ok = AutomationActionSchema.safeParse({
    type: 'send.notification',
    channels: ['email', 'in_app'],
    template_key: 'stripe.charge_succeeded',
  });
  assert.equal(ok.success, true);

  const emptyChannels = AutomationActionSchema.safeParse({
    type: 'send.notification',
    channels: [],
    template_key: 'foo',
  });
  assert.equal(emptyChannels.success, false);

  const badChannel = AutomationActionSchema.safeParse({
    type: 'send.notification',
    channels: ['sms'],
    template_key: 'foo',
  });
  assert.equal(badChannel.success, false);

  const noTemplate = AutomationActionSchema.safeParse({
    type: 'send.notification',
    channels: ['in_app'],
  });
  assert.equal(noTemplate.success, false);
});

test('rejects unknown action.type', () => {
  const r = AutomationActionSchema.safeParse({ type: 'webhook.post', url: 'https://x' });
  assert.equal(r.success, false);
});

test('rejects extra top-level keys (strict)', () => {
  const r = AutomationActionSchema.safeParse({
    type: 'emit.event',
    body: {},
    extraField: 'should-fail',
  });
  assert.equal(r.success, false);
});

test('rejects payload with cross-variant fields (discriminator hygiene)', () => {
  // widget.render fields on a connector.action body — strict() catches this.
  const r = AutomationActionSchema.safeParse({
    type: 'connector.action',
    kind: 'slack',
    actionName: 'post_message',
    channel_id: 'general',
    blocks: [{}],
  });
  assert.equal(r.success, false);
});
