// 🟣 PROVIDER-CLOUD — generic marketplace simulator (the 694 descriptor connectors).
// Runs the REAL factory-built connectors (REST passthrough over the shared engine)
// against the generic descriptor-driven simulator, across categories + auth schemes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installProviderCloud } from '../../../src/modules/connectors/provider-cloud/install';
import { uninstallInterceptor } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds } from '../../../src/modules/connectors/provider-cloud/state';
import { marketplaceMockCredential, marketplaceOrigins } from '../../../src/modules/connectors/provider-cloud/marketplaceMock';
import { providerCloudKinds, mockCredentialFor } from '../../../src/modules/connectors/provider-cloud/mockCredentials';
import { MARKETPLACE_CONNECTORS, MARKETPLACE_DESCRIPTORS } from '../../../src/modules/connectors/marketplace/descriptors';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const BY_KIND = new Map(MARKETPLACE_DESCRIPTORS.map((d) => [d.kind, d]));

function callMarketplace(kind: string, input: unknown, ws = 'ws1', credOverride?: unknown) {
  const conn = (MARKETPLACE_CONNECTORS as Record<string, { actions: Array<{ handler: (i: unknown, c: ConnectorActionContext) => Promise<{ data: unknown }> }> }>)[kind];
  const action = conn.actions[0];
  const credential = credOverride ?? marketplaceMockCredential(BY_KIND.get(kind)!, ws);
  return action.handler(input, { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential });
}

test('marketplace coverage: every one of the 694 kinds is provisionable + has an origin', () => {
  const t0 = Date.now();
  installProviderCloud();
  try {
    // boot cost is bounded
    assert.ok(Date.now() - t0 < 15000, 'install registers all origins in <15s');
    assert.ok(marketplaceOrigins().length > 400, `expected many distinct origins, got ${marketplaceOrigins().length}`);
    assert.ok(providerCloudKinds().length > 700, `head + marketplace kinds, got ${providerCloudKinds().length}`);
    // every descriptor mints a credential through the unified factory
    for (const d of MARKETPLACE_DESCRIPTORS) {
      const cred = mockCredentialFor(d.kind as never, 'wsX');
      assert.ok(cred && JSON.stringify(cred).includes('~ws~wsX~'), `${d.kind}: tenant-scoped credential`);
    }
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace read — Accounting (xero, oauth): real REST passthrough → coherent invoices', async () => {
  installProviderCloud();
  try {
    const res = await callMarketplace('xero', { path: '/Invoices' });
    const data = res.data as { Invoices: Array<{ number: string; total: number }> };
    assert.ok(Array.isArray(data.Invoices) && data.Invoices.length > 0);
    assert.equal(typeof data.Invoices[0].total, 'number');
    assert.ok(data.Invoices.some((i) => i.number === 'INV-2001'), 'universe-coherent');
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace read — E-commerce (shopify, oauth + {shop} placeholder): orders', async () => {
  installProviderCloud();
  try {
    const res = await callMarketplace('shopify', { path: '/orders.json' });
    const data = res.data as { orders: unknown[] };
    assert.ok(Array.isArray(data.orders) && data.orders.length > 0);
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace read — api_key header scheme (apollo_io, X-Api-Key): contacts', async () => {
  installProviderCloud();
  try {
    const res = await callMarketplace('apollo_io', { path: '/v1/contacts' });
    const data = res.data as { contacts: Array<{ email: string }> };
    assert.ok(Array.isArray(data.contacts) && data.contacts.length > 0);
    assert.ok(data.contacts[0].email.includes('@'));
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace read — Scheduling (calendly, bearer): events', async () => {
  installProviderCloud();
  try {
    const res = await callMarketplace('calendly', { path: '/event_types' });
    const data = res.data as { event_types: unknown[] };
    assert.ok(Array.isArray(data.event_types) && data.event_types.length > 0);
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace write — POST echoes a created resource with an id', async () => {
  installProviderCloud();
  try {
    const res = await callMarketplace('xero', { path: '/Invoices', method: 'POST', body: { Contact: 'Acme', Total: 4800 } });
    const data = res.data as { id: string; Total: number };
    assert.ok(data.id);
    assert.equal(data.Total, 4800);
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});

test('marketplace auth — missing credential → the real engine surfaces an http error', async () => {
  installProviderCloud();
  try {
    await assert.rejects(() => callMarketplace('xero', { path: '/Invoices' }, 'ws1', {}), /http_401|unauthorized/i);
  } finally {
    uninstallInterceptor();
    clearWorlds();
  }
});
