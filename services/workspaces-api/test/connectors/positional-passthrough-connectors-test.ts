#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — positional/secret-injecting passthrough wiring tests.
//
// HubSpot dispatches via the shared helper (single-object + positional args).
// Plaid is bespoke: it auto-injects the binding's default Item access_token so
// the agent never handles that vault secret. Both unwrap to the payload.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';
import { hubspotActions } from '../../src/modules/connectors/adapters/hubspot/actions';
import { __setHubspotClientFactory } from '../../src/modules/connectors/adapters/hubspot/client';
import { plaidActions } from '../../src/modules/connectors/adapters/plaid/actions';
import { __setPlaidClientFactory } from '../../src/modules/connectors/adapters/plaid/client';

const ctx = (credential: unknown): ConnectorActionContext =>
  ({ bindingId: 'b', workspaceId: 'w', principalId: 'p', credential });

// ── HubSpot ─────────────────────────────────────────────────────────────────

test('hubspot: one passthrough action named "api"', () => {
  assert.equal(hubspotActions.length, 1);
  assert.equal(hubspotActions[0].name, 'api');
});

test('hubspot: single-object create dispatches with params', async () => {
  const calls: unknown[] = [];
  __setHubspotClientFactory(() => ({ crm: { contacts: { basicApi: { create(a: unknown) { calls.push(a); return { id: '1' }; } } } } }) as any);
  try {
    const out = await hubspotActions[0].handler(
      { method: 'crm.contacts.basicApi.create', params: { properties: { email: 'a@b.com' } } },
      ctx({ access_token: 't' }),
    );
    assert.deepEqual(calls[0], { properties: { email: 'a@b.com' } });
    assert.deepEqual(out.data, { id: '1' });
  } finally { __setHubspotClientFactory(null); }
});

test('hubspot: positional getById dispatches via args', async () => {
  let seen: unknown[] = [];
  __setHubspotClientFactory(() => ({ crm: { contacts: { basicApi: { getById(...a: unknown[]) { seen = a; return { id: 'x' }; } } } } }) as any);
  try {
    await hubspotActions[0].handler({ method: 'crm.contacts.basicApi.getById', args: ['12345'] }, ctx({ access_token: 't' }));
    assert.deepEqual(seen, ['12345']);
  } finally { __setHubspotClientFactory(null); }
});

// ── Plaid ─────────────────────────────────────────────────────────────────────

test('plaid: one passthrough action named "api"', () => {
  assert.equal(plaidActions.length, 1);
  assert.equal(plaidActions[0].name, 'api');
});

test('plaid: injects default access_token + unwraps axios .data', async () => {
  let seen: any;
  __setPlaidClientFactory(() => ({ transactionsGet(a: unknown) { seen = a; return { data: { transactions: [] } }; } }) as any);
  try {
    const out = await plaidActions[0].handler(
      { method: 'transactionsGet', params: { start_date: '2026-01-01', end_date: '2026-02-01' } },
      ctx({ clientId: 'c', secret: 's', access_token: 'tok-default' }),
    );
    assert.equal(seen.access_token, 'tok-default');           // injected, agent never passed it
    assert.equal(seen.start_date, '2026-01-01');
    assert.deepEqual(out.data, { transactions: [] });          // axios .data unwrapped
  } finally { __setPlaidClientFactory(null); }
});

test('plaid: agent-supplied access_token is NOT overwritten', async () => {
  let seen: any;
  __setPlaidClientFactory(() => ({ accountsGet(a: unknown) { seen = a; return { data: {} }; } }) as any);
  try {
    await plaidActions[0].handler(
      { method: 'accountsGet', params: { access_token: 'explicit' } },
      ctx({ clientId: 'c', secret: 's', access_token: 'tok-default' }),
    );
    assert.equal(seen.access_token, 'explicit');
  } finally { __setPlaidClientFactory(null); }
});
