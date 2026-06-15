#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — REST passthrough wiring tests.
//
// The no-SDK connectors share a uniform request(path, {method, body, query})
// seam (whatsapp adds {phone_number_id} substitution). The shared dispatch is
// covered in rest-passthrough helper logic; these verify each connector's
// wiring: exactly one `request` action, credential resolves the client, and the
// {path, method, query, body} forwards to client.request.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectorActionContext, ConnectorActionDefinition } from '../../src/modules/connectors/types';

import { brexActions } from '../../src/modules/connectors/adapters/brex/actions';
import { __setBrexClientFactory } from '../../src/modules/connectors/adapters/brex/client';
import { cloudflareActions } from '../../src/modules/connectors/adapters/cloudflare/actions';
import { __setCloudflareClientFactory } from '../../src/modules/connectors/adapters/cloudflare/client';
import { mercuryActions } from '../../src/modules/connectors/adapters/mercury/actions';
import { __setMercuryClientFactory } from '../../src/modules/connectors/adapters/mercury/client';
import { paddleActions } from '../../src/modules/connectors/adapters/paddle/actions';
import { __setPaddleClientFactory } from '../../src/modules/connectors/adapters/paddle/client';
import { qontoActions } from '../../src/modules/connectors/adapters/qonto/actions';
import { __setQontoClientFactory } from '../../src/modules/connectors/adapters/qonto/client';
import { rampActions } from '../../src/modules/connectors/adapters/ramp/actions';
import { __setRampClientFactory } from '../../src/modules/connectors/adapters/ramp/client';
import { revolutActions } from '../../src/modules/connectors/adapters/revolut/actions';
import { __setRevolutClientFactory } from '../../src/modules/connectors/adapters/revolut/client';
import { wiseActions } from '../../src/modules/connectors/adapters/wise/actions';
import { __setWiseClientFactory } from '../../src/modules/connectors/adapters/wise/client';
import { lemonSqueezyActions } from '../../src/modules/connectors/adapters/lemon_squeezy/actions';
import { __setLemonSqueezyClientFactory } from '../../src/modules/connectors/adapters/lemon_squeezy/client';
import { whatsappActions } from '../../src/modules/connectors/adapters/whatsapp/actions';
import { __setWhatsappClientFactory } from '../../src/modules/connectors/adapters/whatsapp/client';

const ctx = (credential: unknown): ConnectorActionContext =>
  ({ bindingId: 'b', workspaceId: 'w', principalId: 'p', credential });

interface Call { path: string; init: any }
// A stub client exposing the uniform request seam, recording each call.
function restStub(ret: unknown, calls: Call[]) {
  return { request: async (path: string, init: any) => { calls.push({ path, init }); return ret; } };
}

interface Case {
  kind: string;
  actions: ReadonlyArray<ConnectorActionDefinition>;
  install: (stub: any) => () => void;
  cred: unknown;
}

const cases: Case[] = [
  { kind: 'brex', actions: brexActions, install: (s) => (__setBrexClientFactory(() => s), () => __setBrexClientFactory(null)), cred: { access_token: 't' } },
  { kind: 'cloudflare', actions: cloudflareActions, install: (s) => (__setCloudflareClientFactory(() => s), () => __setCloudflareClientFactory(null)), cred: { apiToken: 't' } },
  { kind: 'mercury', actions: mercuryActions, install: (s) => (__setMercuryClientFactory(() => s), () => __setMercuryClientFactory(null)), cred: { token: 't' } },
  { kind: 'paddle', actions: paddleActions, install: (s) => (__setPaddleClientFactory(() => s), () => __setPaddleClientFactory(null)), cred: { apiKey: 't', env: 'sandbox' } },
  { kind: 'qonto', actions: qontoActions, install: (s) => (__setQontoClientFactory(() => s), () => __setQontoClientFactory(null)), cred: { login: 'l', secretKey: 's' } },
  { kind: 'ramp', actions: rampActions, install: (s) => (__setRampClientFactory(() => s), () => __setRampClientFactory(null)), cred: { access_token: 't' } },
  { kind: 'revolut', actions: revolutActions, install: (s) => (__setRevolutClientFactory(() => s), () => __setRevolutClientFactory(null)), cred: { access_token: 't', env: 'sandbox' } },
  { kind: 'wise', actions: wiseActions, install: (s) => (__setWiseClientFactory(() => s), () => __setWiseClientFactory(null)), cred: { token: 't', profileId: 1, env: 'sandbox' } },
  { kind: 'lemon_squeezy', actions: lemonSqueezyActions, install: (s) => (__setLemonSqueezyClientFactory(() => s), () => __setLemonSqueezyClientFactory(null)), cred: { apiKey: 't' } },
];

for (const c of cases) {
  test(`${c.kind}: one passthrough action named "request"`, () => {
    assert.equal(c.actions.length, 1);
    assert.equal(c.actions[0].name, 'request');
  });

  test(`${c.kind}: forwards {path, method, query, body} to client.request`, async () => {
    const calls: Call[] = [];
    const restore = c.install(restStub({ ok: true }, calls));
    try {
      const out = await c.actions[0].handler(
        { path: '/v1/things', method: 'POST', query: { limit: 5 }, body: { a: 1 } },
        ctx(c.cred),
      );
      assert.equal(calls[0].path, '/v1/things');
      assert.equal(calls[0].init.method, 'POST');
      assert.deepEqual(calls[0].init.query, { limit: 5 });
      assert.deepEqual(calls[0].init.body, { a: 1 });
      assert.deepEqual(out.data, { ok: true });
    } finally { restore(); }
  });
}

// ── WhatsApp: {phone_number_id} substitution happens inside the client ─────────

test('whatsapp: one passthrough action named "request"', () => {
  assert.equal(whatsappActions.length, 1);
  assert.equal(whatsappActions[0].name, 'request');
});

test('whatsapp: forwards path verbatim (client substitutes {phone_number_id})', async () => {
  const calls: Call[] = [];
  __setWhatsappClientFactory((accessToken, phoneNumberId) => ({
    phoneNumberId,
    request: async (path: string, init: any) => { calls.push({ path, init }); return { messages: [{ id: 'wamid' }] }; },
  }) as any);
  try {
    const out = await whatsappActions[0].handler(
      { path: '{phone_number_id}/messages', method: 'POST', body: { messaging_product: 'whatsapp', to: '15551230000', type: 'text', text: { body: 'Hi' } } },
      ctx({ accessToken: 'tok', phoneNumberId: 'PNID' }),
    );
    assert.equal(calls[0].path, '{phone_number_id}/messages'); // action passes through; client resolves it
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(out.data, { messages: [{ id: 'wamid' }] });
  } finally { __setWhatsappClientFactory(null); }
});

test('whatsapp client resolves {phone_number_id} in the URL', async () => {
  // Exercise the real default factory's URL builder via fetch stub.
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: any) => { seen.push(String(url)); return { ok: true, json: async () => ({ ok: true }) } as any; }) as any;
  try {
    __setWhatsappClientFactory(null); // production factory
    await whatsappActions[0].handler(
      { path: '{phone_number_id}/messages', method: 'POST', body: { messaging_product: 'whatsapp' } },
      ctx({ accessToken: 'tok', phoneNumberId: 'PN999' }),
    );
    assert.match(seen[0], /\/PN999\/messages$/);
  } finally { globalThis.fetch = realFetch; }
});
