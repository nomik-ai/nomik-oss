#!/usr/bin/env tsx
// Contract test for the controller-layer wire schema POST
// /v1/workspaces/:id/connectors/:kind/connections accepts.
//
// Regression context: pre-2026-05-26 CreateConnectionBodySchema hardcoded
// `payload: z.object({ apiKey: z.string().min(1) }).passthrough()`, which
// silently broke every non-LLM api_key marketplace kind — Qonto, Twilio,
// Wise, Mercury, Plaid, GoCardless, Lemon Squeezy, Paddle, Vapi, WhatsApp —
// because their payload shapes (`{ login, secretKey }`, `{ accountSid,
// authToken }`, …) tripped a 400 invalid-body before the per-kind validator
// ever ran. Shape enforcement lives in validateLlmCredential /
// validateMarketplaceCredential; the controller body schema is intentionally
// shape-agnostic.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:connectors:create-connection-body-schema

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CreateConnectionBodySchema } from '../../src/modules/connectors/ConnectorsController';

test('accepts LLM-shaped { apiKey } payload', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: { apiKey: 'sk-ant-xxx' },
  });
  assert.equal(r.success, true);
});

test('accepts Qonto-shaped { login, secretKey } payload (the original bug)', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: { login: 'acme-org-1', secretKey: 'sk_live_xxx' },
  });
  assert.equal(r.success, true);
});

test('accepts Twilio-shaped { accountSid, authToken } payload', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: { accountSid: 'AC' + 'a'.repeat(32), authToken: 'tok' },
  });
  assert.equal(r.success, true);
});

test('accepts WhatsApp-shaped { accessToken, phoneNumberId } payload', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: { accessToken: 'EAA...', phoneNumberId: '12345' },
  });
  assert.equal(r.success, true);
});

test('accepts empty payload (per-kind validator returns malformed_payload)', () => {
  // Shape-agnostic by design — emptiness is the per-kind validator's call,
  // not the wire schema's.
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: {},
  });
  assert.equal(r.success, true);
});

test('rejects non-object payload (e.g. string)', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: 'not-an-object',
  });
  assert.equal(r.success, false);
});

test('rejects missing payload', () => {
  const r = CreateConnectionBodySchema.safeParse({ authMode: 'api_key' });
  assert.equal(r.success, false);
});

test('rejects missing authMode', () => {
  const r = CreateConnectionBodySchema.safeParse({ payload: { apiKey: 'x' } });
  assert.equal(r.success, false);
});

test('rejects unknown authMode value', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'sorcery',
    payload: { apiKey: 'x' },
  });
  assert.equal(r.success, false);
});

test('rejects extra top-level keys (strict)', () => {
  const r = CreateConnectionBodySchema.safeParse({
    authMode: 'api_key',
    payload: { apiKey: 'x' },
    extraneous: 'no',
  });
  assert.equal(r.success, false);
});
