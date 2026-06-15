// 🟣 PROVIDER-CLOUD — end-to-end proof of the wire-level mock framework.
//
// node:test (tsx --test), NOT jest: this exercises undici's global dispatcher +
// nock, and jest's `testEnvironment: node` vm sandbox breaks the global-dispatcher
// symbol sharing. Real-Node node:test — the repo's connector-test convention — is
// the correct runner. See docs/specs/MOCK-PROVIDER-CLOUD.md §7.
//
// Runs the REAL adapter (real client, real auth, real parse, real unwrap) against
// the simulated provider cloud, across the routing strategies + transports:
//   • stripe  — clean-REST SDK, default node-http transport → caught by NOCK
//   • mercury — raw global fetch → caught by UNDICI MockAgent
//   • slack   — RPC SDK (axios/node-http) → caught by NOCK
// plus mutable writes, per-workspace tenancy isolation, OAuth refresh, webhook.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getGlobalDispatcher } from 'undici';
import nock from 'nock';
import { installInterceptor, uninstallInterceptor, registerSimulator, isInstalled } from '../../src/modules/connectors/provider-cloud/interceptor';
import { installProviderCloud, installProviderCloudIfEnabled } from '../../src/modules/connectors/provider-cloud/install';
import { clearWorlds, mockToken } from '../../src/modules/connectors/provider-cloud/state';
import { stripeSignatureHeader } from '../../src/modules/connectors/provider-cloud/webhooks';
import { stripeApiAction } from '../../src/modules/connectors/adapters/stripe/actions';
import { mercuryRequestAction } from '../../src/modules/connectors/adapters/mercury/actions';
import { slackApiAction } from '../../src/modules/connectors/adapters/slack/actions';
import { refreshOAuthToken } from '../../src/modules/connectors/oauthRefresh';
import { verifyStripeSignature } from '../../src/modules/connectors/adapters/stripe/webhook';
import { INVOICES } from '../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const ctx = (credential: unknown): ConnectorActionContext => ({ bindingId: 'b1', workspaceId: 'ws-test', principalId: 'p1', credential });
const stripeCred = (ws: string) => ({ access_token: mockToken('sk_test_mock', ws, 'stripe') });
const mercuryCred = (ws: string) => ({ token: mockToken('mercury_secret', ws, 'mercury') });
const slackCred = (ws: string) => ({ access_token: mockToken('xoxb-mock', ws, 'slack') });

function cleanup(): void {
  uninstallInterceptor();
  clearWorlds();
}

test('stripe (SDK default node-http → nock): real SDK parses the wire response, universe-coherent', async () => {
  installProviderCloud();
  try {
    const res = await stripeApiAction.handler({ method: 'invoices.list' }, ctx(stripeCred('ws1')));
    const data = res.data as { object: string; has_more: boolean; data: Array<{ object: string; number: string; total: number }> };
    assert.equal(data.object, 'list');
    assert.equal(data.has_more, false);
    assert.equal(data.data[0].object, 'invoice');
    const inv2001 = data.data.find((i) => i.number === 'INV-2001');
    assert.equal(inv2001?.total, INVOICES.find((i) => i.number === 'INV-2001')!.amountCents);
  } finally {
    cleanup();
  }
});

test('stripe write: POST customers.create mutates the world; a follow-up list reads it back', async () => {
  installProviderCloud();
  try {
    const created = await stripeApiAction.handler({ method: 'customers.create', params: { email: 'new@acme.io', name: 'New Co' } }, ctx(stripeCred('ws1')));
    const cust = created.data as { object: string; id: string; email: string };
    assert.equal(cust.object, 'customer');
    assert.equal(cust.email, 'new@acme.io');
    const list = await stripeApiAction.handler({ method: 'customers.list' }, ctx(stripeCred('ws1')));
    const ids = (list.data as { data: Array<{ id: string }> }).data.map((c) => c.id);
    assert.ok(ids.includes(cust.id), 'newly-created customer present in the list (world mutated via the wire)');
  } finally {
    cleanup();
  }
});

test('tenancy isolation: a write in ws1 is invisible to ws2 (world keyed by token-derived workspace)', async () => {
  installProviderCloud();
  try {
    const c1 = await stripeApiAction.handler({ method: 'customers.create', params: { email: 'a@ws1.io', name: 'WS1 Co' } }, ctx(stripeCred('ws1')));
    const id1 = (c1.data as { id: string }).id;
    const ws2list = await stripeApiAction.handler({ method: 'customers.list' }, ctx(stripeCred('ws2')));
    const ws2ids = (ws2list.data as { data: Array<{ id: string }> }).data.map((c) => c.id);
    assert.ok(!ws2ids.includes(id1), 'ws2 must NOT see ws1\'s new customer');
  } finally {
    cleanup();
  }
});

test('mercury (raw fetch → undici): real adapter parses a Mercury-shaped response', async () => {
  installProviderCloud();
  try {
    const res = await mercuryRequestAction.handler({ path: '/accounts' }, ctx(mercuryCred('ws1')));
    const data = res.data as { accounts: Array<{ availableBalance: number; routingNumber: string }> };
    assert.equal(data.accounts.length, 2);
    assert.equal(data.accounts[0].availableBalance, 201706.71);
    assert.equal(data.accounts[0].routingNumber, '021000021');
  } finally {
    cleanup();
  }
});

test('slack (RPC SDK → nock): conversations.list returns the seeded channels', async () => {
  installProviderCloud();
  try {
    const res = await slackApiAction.handler({ method: 'conversations.list' }, ctx(slackCred('ws1')));
    const data = res.data as { ok: boolean; channels: Array<{ name: string }> };
    assert.equal(data.ok, true);
    assert.ok(data.channels.some((c) => c.name === 'finance'));
  } finally {
    cleanup();
  }
});

test('slack write (RPC → nock): chat.postMessage appends; conversations.history reads it back', async () => {
  installProviderCloud();
  try {
    await slackApiAction.handler({ method: 'chat.postMessage', params: { channel: 'C0FINANCE', text: 'hello from nomik' } }, ctx(slackCred('ws1')));
    const hist = await slackApiAction.handler({ method: 'conversations.history', params: { channel: 'C0FINANCE' } }, ctx(slackCred('ws1')));
    const msgs = (hist.data as { messages: Array<{ text: string }> }).messages;
    assert.ok(msgs.some((m) => m.text === 'hello from nomik'), 'posted message present in history (world mutated via RPC)');
  } finally {
    cleanup();
  }
});

test('slack error mapping: an ok:false envelope makes the REAL SDK throw (unknown_method)', async () => {
  installProviderCloud();
  try {
    // The real @slack/web-api SDK detects ok:false on the wire and throws
    // `An API error occurred: unknown_method` before the adapter's unwrap even runs.
    await assert.rejects(
      () => slackApiAction.handler({ method: 'reactions.add', params: { channel: 'C0FINANCE' } }, ctx(slackCred('ws1'))),
      /unknown_method/,
    );
  } finally {
    cleanup();
  }
});

test('mercury auth on the wire: the workspace-scoped token is transmitted as a real Bearer header', async () => {
  let seenAuth: string | undefined;
  installInterceptor();
  registerSimulator('https://api.mercury.com', (req) => {
    seenAuth = req.headers['authorization'];
    return { statusCode: 200, body: { accounts: [] } };
  });
  try {
    await mercuryRequestAction.handler({ path: '/accounts' }, ctx(mercuryCred('ws7')));
    assert.equal(seenAuth, `Bearer ${mockToken('mercury_secret', 'ws7', 'mercury')}`);
  } finally {
    cleanup();
  }
});

test('oauth refresh: the real refreshOAuthToken path hits the stubbed token endpoint', async () => {
  installProviderCloud();
  try {
    // MOCK-CONNECT-PARITY §1.5 — rotation must KEEP the ~ws~ tenancy marker.
    // (The pre-parity stub returned a bare 'mock_rotated_access_token', which
    // silently dropped the workspace scope → __default__ world bleed.)
    const out = await refreshOAuthToken({
      tokenUrl: 'https://connect.stripe.com/oauth/token',
      clientId: 'ci', clientSecret: 'cs',
      refreshToken: mockToken('refresh', 'ws9', 'stripe'),
    });
    assert.equal(out.access_token, mockToken('sk_test_mock', 'ws9', 'stripe'));
    assert.equal(out.expires_in, 3600);
    assert.ok(String(out.refresh_token).includes('~ws~ws9~stripe'));
    // A tenancy-less refresh token fails VISIBLY (invalid_grant), never silently
    // scoping to the shared default world.
    await assert.rejects(
      () => refreshOAuthToken({ tokenUrl: 'https://connect.stripe.com/oauth/token', clientId: 'ci', clientSecret: 'cs', refreshToken: 'rt' }),
    );
  } finally {
    cleanup();
  }
});

test('webhook fire: signature is accepted by the REAL verifier; a tampered body is rejected', () => {
  const secret = 'whsec_mock';
  const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' });
  const t = Math.floor(Date.now() / 1000);
  const header = stripeSignatureHeader(body, secret, t);
  assert.equal(verifyStripeSignature(body, header, secret), true);
  assert.equal(verifyStripeSignature(`${body} `, header, secret), false);
});

test('OFF = REAL ENDPOINTS: unset MOCK_PROVIDER_CLOUD installs nothing; fetch + http untouched', () => {
  const prev = process.env.MOCK_PROVIDER_CLOUD;
  delete process.env.MOCK_PROVIDER_CLOUD;
  const dispatcherBefore = getGlobalDispatcher();
  try {
    installProviderCloudIfEnabled();
    // Nothing installed → real provider endpoints are reached exactly as in prod.
    assert.equal(isInstalled(), false, 'interceptor not installed when toggle is off');
    assert.equal(getGlobalDispatcher(), dispatcherBefore, 'global fetch dispatcher UNCHANGED → real endpoints (the 692 fetch marketplace + raw-fetch head)');
    assert.equal(nock.activeMocks().length, 0, 'no nock interceptors → node-http SDKs (stripe/slack/square) hit real endpoints');
  } finally {
    if (prev !== undefined) process.env.MOCK_PROVIDER_CLOUD = prev;
  }
});
