#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — per-connector passthrough wiring tests.
//
// The shared dispatch/guard logic is exhaustively covered in
// sdk-passthrough-test.ts. These tests verify each SDK connector's WIRING:
//   - exactly one passthrough action named `api`,
//   - getClient resolves the right client root from the binding credential,
//   - the named method dispatches with the supplied params and the data unwraps.
// All mocking is at the SDK-method seam via each adapter's __set*Factory.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectorActionContext, ConnectorActionDefinition } from '../../src/modules/connectors/types';

import { slackActions } from '../../src/modules/connectors/adapters/slack/actions';
import { __setSlackClientFactory } from '../../src/modules/connectors/adapters/slack/client';
import { githubActions } from '../../src/modules/connectors/adapters/github/actions';
import { __setOctokitFactory } from '../../src/modules/connectors/adapters/github/client';
import { notionActions } from '../../src/modules/connectors/adapters/notion/actions';
import { __setNotionClientFactory } from '../../src/modules/connectors/adapters/notion/client';
import { stripeActions } from '../../src/modules/connectors/adapters/stripe/actions';
import { __setStripeClientFactory } from '../../src/modules/connectors/adapters/stripe/client';
import { intercomActions } from '../../src/modules/connectors/adapters/intercom/actions';
import { __setIntercomClientFactory } from '../../src/modules/connectors/adapters/intercom/client';
import { jiraActions } from '../../src/modules/connectors/adapters/jira/actions';
import { __setJiraClientFactory } from '../../src/modules/connectors/adapters/jira/client';
import { twilioActions } from '../../src/modules/connectors/adapters/twilio/actions';
import { __setTwilioClientFactory } from '../../src/modules/connectors/adapters/twilio/client';
import { zendeskActions } from '../../src/modules/connectors/adapters/zendesk/actions';
import { __setZendeskClientFactory } from '../../src/modules/connectors/adapters/zendesk/client';
import { vapiActions } from '../../src/modules/connectors/adapters/vapi/actions';
import { __setVapiClientFactory } from '../../src/modules/connectors/adapters/vapi/client';
import { gocardlessActions } from '../../src/modules/connectors/adapters/gocardless/actions';
import { __setGocardlessClientFactory } from '../../src/modules/connectors/adapters/gocardless/client';

const ctx = (credential: unknown): ConnectorActionContext =>
  ({ bindingId: 'b', workspaceId: 'w', principalId: 'p', credential });

// Build a nested stub whose leaf at `path` records its arg + returns `ret`.
function stubWithMethod(path: string, ret: unknown, calls: Array<{ arg: unknown }>): any {
  const leaf = (arg: unknown) => { calls.push({ arg }); return ret; };
  const parts = path.split('.');
  const root: any = {};
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] = {}; cur = cur[parts[i]]; }
  cur[parts[parts.length - 1]] = leaf;
  return root;
}

interface Case {
  kind: string;
  actions: ReadonlyArray<ConnectorActionDefinition>;
  install: (stub: any) => () => void;
  cred: unknown;
  method: string;
  ret: unknown;
  expectData: unknown;
  /** Dispatch params. Defaults to { hello: 'world' }; set per-case when the adapter's passthrough
   *  validator requires specific keys (e.g. slack chat.* requires params.channel — added 71f32264). */
  params?: Record<string, unknown>;
}

const twilioInstance = { sid: 'SM1', toJSON() { return { sid: 'SM1' }; } };

const cases: Case[] = [
  { kind: 'slack', actions: slackActions,
    install: (s) => (__setSlackClientFactory(() => s as any), () => __setSlackClientFactory(null)),
    cred: { access_token: 't' }, method: 'chat.postMessage', params: { channel: 'C0123456789', text: 'hi' }, ret: { ok: true, ts: '1.0' }, expectData: { ok: true, ts: '1.0' } },
  { kind: 'github', actions: githubActions,
    install: (s) => (__setOctokitFactory(() => s as any), () => __setOctokitFactory(null)),
    cred: { access_token: 't' }, method: 'rest.issues.create', params: { owner: 'acme', repo: 'web' }, ret: { data: { number: 7 }, status: 201 }, expectData: { number: 7 } },
  { kind: 'notion', actions: notionActions,
    install: (s) => (__setNotionClientFactory(() => s as any), () => __setNotionClientFactory(null)),
    cred: { access_token: 't' }, method: 'pages.create', ret: { id: 'p1' }, expectData: { id: 'p1' } },
  { kind: 'stripe', actions: stripeActions,
    install: (s) => (__setStripeClientFactory(() => ({ client: s, connectedAccountId: undefined }) as any), () => __setStripeClientFactory(null)),
    cred: { access_token: 't' }, method: 'customers.create', ret: { id: 'cus_1' }, expectData: { id: 'cus_1' } },
  { kind: 'intercom', actions: intercomActions,
    install: (s) => (__setIntercomClientFactory(() => s as any), () => __setIntercomClientFactory(null)),
    cred: { access_token: 't' }, method: 'contacts.create', ret: { id: 'c1' }, expectData: { id: 'c1' } },
  { kind: 'jira', actions: jiraActions,
    install: (s) => (__setJiraClientFactory(() => s as any), () => __setJiraClientFactory(null)),
    cred: { access_token: 't', cloudid: 'cid' }, method: 'issues.createIssue', ret: { id: '10001' }, expectData: { id: '10001' } },
  { kind: 'twilio', actions: twilioActions,
    install: (s) => (__setTwilioClientFactory(() => s as any), () => __setTwilioClientFactory(null)),
    cred: { accountSid: 'AC', authToken: 'tok' }, method: 'messages.create', ret: twilioInstance, expectData: { sid: 'SM1' } },
  { kind: 'zendesk', actions: zendeskActions,
    install: (s) => (__setZendeskClientFactory(() => s as any), () => __setZendeskClientFactory(null)),
    cred: { access_token: 't', subdomain: 'acme' }, method: 'tickets.create', ret: { ticket: { id: 1 } }, expectData: { ticket: { id: 1 } } },
  { kind: 'vapi', actions: vapiActions,
    install: (s) => (__setVapiClientFactory(() => s as any), () => __setVapiClientFactory(null)),
    cred: { apiKey: 'k' }, method: 'calls.create', ret: { id: 'call1' }, expectData: { id: 'call1' } },
  { kind: 'gocardless', actions: gocardlessActions,
    install: (s) => (__setGocardlessClientFactory(() => s as any), () => __setGocardlessClientFactory(null)),
    cred: { token: 't' }, method: 'payments.create', ret: { id: 'PM1' }, expectData: { id: 'PM1' } },
];

for (const c of cases) {
  test(`${c.kind}: exactly one passthrough action named "api"`, () => {
    assert.equal(c.actions.length, 1);
    assert.equal(c.actions[0].name, 'api');
  });

  test(`${c.kind}: dispatches "${c.method}" with params + unwraps data`, async () => {
    const calls: Array<{ arg: unknown }> = [];
    const restore = c.install(stubWithMethod(c.method, c.ret, calls));
    const params = c.params ?? { hello: 'world' };
    try {
      const out = await c.actions[0].handler({ method: c.method, params }, ctx(c.cred));
      assert.deepEqual(calls[0].arg, params);
      assert.deepEqual(out.data, c.expectData);
    } finally { restore(); }
  });
}

// Representative guard checks (the helper covers the rest).
test('slack: { ok:false } envelope maps to a thrown failure', async () => {
  const restore = (__setSlackClientFactory(() => ({ chat: { postMessage: () => ({ ok: false, error: 'channel_not_found' }) } }) as any), () => __setSlackClientFactory(null));
  try {
    await assert.rejects(
      () => slackActions[0].handler({ method: 'chat.postMessage', params: { channel: 'X', text: 't' } }, ctx({ access_token: 't' })),
      /channel_not_found/,
    );
  } finally { restore(); }
});

test('missing credential throws per connector', async () => {
  // channel provided so the params validator passes and the MISSING-CREDENTIAL path is what throws.
  await assert.rejects(() => slackActions[0].handler({ method: 'chat.postMessage', params: { channel: 'C1', text: 't' } }, ctx({})), /access_token/);
  await assert.rejects(() => zendeskActions[0].handler({ method: 'tickets.list' }, ctx({ access_token: 't' })), /subdomain/);
  await assert.rejects(() => gocardlessActions[0].handler({ method: 'payments.list' }, ctx({})), /gocardless/);
});
