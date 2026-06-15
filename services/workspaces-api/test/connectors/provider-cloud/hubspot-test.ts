// 🟣 PROVIDER-CLOUD — HubSpot simulator verified by the REAL @hubspot/api-client SDK.
//
// The real adapter (hubspot.api SDK passthrough) builds requests with the real SDK,
// the SDK ships them over node-fetch → the nock interceptor → our simulator, and the
// SDK's ObjectSerializer/ApiException machinery PARSES the reply. A wrong shape or
// status throws — that's the correctness gate. Covers a READ (getPage), a search, a
// getById, a WRITE (create), and a write→read-back (the created contact is found by id
// AND by search), plus an auth-failure and a 404.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  installInterceptor,
  uninstallInterceptor,
  registerSimulator,
} from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { hubspotSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/hubspot';
import { hubspotActions } from '../../../src/modules/connectors/adapters/hubspot/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.hubapi.com';
const action = hubspotActions[0]; // the single `hubspot.api` SDK-passthrough action

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    // Real cred shape getHubspotClient reads: { access_token }. Token body carries
    // the workspace marker so state.ts scopes the world to ws1.
    credential: { access_token: mockToken('pat-na1', 'ws1', 'hubspot') },
  };
}

function setup() {
  installInterceptor();
  registerSimulator(ORIGIN, hubspotSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('getPage contacts — real SDK parses the { results } collection envelope', async () => {
  setup();
  try {
    const res = await action.handler(
      { method: 'crm.contacts.basicApi.getPage', args: [10] },
      ctx(),
    );
    const data = res.data as { results: Array<{ id: string; properties: Record<string, string> }> };
    assert.ok(Array.isArray(data.results), 'results is an array');
    assert.ok(data.results.length > 0, 'seeded contacts present');
    // Universe coherence — a Northwind customer contact is present.
    const emails = data.results.map((r) => r.properties.email);
    assert.ok(emails.some((e) => e?.endsWith('@acme.io')), `acme contact present (got ${emails.join(',')})`);
    // Real object shape the SDK deserialized.
    const c = data.results[0];
    assert.equal(typeof c.id, 'string');
    assert.ok(c.properties && typeof c.properties === 'object');
  } finally {
    teardown();
  }
});

test('getPage companies — universe companies surface', async () => {
  setup();
  try {
    const res = await action.handler({ method: 'crm.companies.basicApi.getPage' }, ctx());
    const data = res.data as { results: Array<{ properties: Record<string, string> }> };
    const names = data.results.map((r) => r.properties.name);
    assert.ok(names.includes('Acme Robotics'), `Acme company present (got ${names.join(', ')})`);
    assert.ok(names.includes('BrightFin Capital'), 'BrightFin company present');
  } finally {
    teardown();
  }
});

test('searchApi.doSearch contacts — real { total, results } search envelope + filter', async () => {
  setup();
  try {
    const res = await action.handler(
      {
        method: 'crm.contacts.searchApi.doSearch',
        params: {
          filterGroups: [{ filters: [{ propertyName: 'lifecyclestage', operator: 'EQ', value: 'customer' }] }],
          limit: 100,
        },
      },
      ctx(),
    );
    const data = res.data as { total: number; results: Array<{ properties: Record<string, string> }> };
    assert.equal(typeof data.total, 'number', 'search returns total');
    assert.ok(data.total > 0, 'matched customers');
    assert.ok(data.results.every((r) => r.properties.lifecyclestage === 'customer'), 'all results match the filter');
  } finally {
    teardown();
  }
});

test('getById deal — real object shape + associations block', async () => {
  setup();
  try {
    // 40001 = the first universe deal (Acme — Annual). args = [id, properties?, propsHistory?, associations?]
    const res = await action.handler(
      { method: 'crm.deals.basicApi.getById', args: ['40001', undefined, undefined, ['contacts', 'companies']] },
      ctx(),
    );
    const data = res.data as {
      id: string;
      properties: Record<string, string>;
      associations?: Record<string, { results: Array<{ id: string }> }>;
    };
    assert.equal(data.id, '40001');
    assert.equal(data.properties.dealname, 'Acme Robotics — Annual');
    // Amount = sum of Acme universe invoices in dollars: 480000 + 120000 cents = 6000.
    assert.equal(data.properties.amount, '6000', 'deal amount derived from universe invoices');
    assert.ok(data.associations?.companies?.results?.length, 'associations block present');
  } finally {
    teardown();
  }
});

test('create contact (WRITE) → 201 object, then read back by id AND by search', async () => {
  setup();
  try {
    const created = await action.handler(
      {
        method: 'crm.contacts.basicApi.create',
        params: {
          properties: {
            email: 'newlead@northwind.example',
            firstname: 'Pat',
            lastname: 'Newlead',
            lifecyclestage: 'lead',
          },
        },
      },
      ctx(),
    );
    const c = created.data as { id: string; properties: Record<string, string> };
    assert.equal(typeof c.id, 'string', 'created contact minted a numeric-string id');
    assert.equal(c.properties.email, 'newlead@northwind.example');

    // Read back by id — the write mutated the world.
    const fetched = await action.handler(
      { method: 'crm.contacts.basicApi.getById', args: [c.id] },
      ctx(),
    );
    const f = fetched.data as { id: string; properties: Record<string, string> };
    assert.equal(f.id, c.id, 'read-back returns the same id');
    assert.equal(f.properties.firstname, 'Pat');

    // Read back by search (full-text) — the new record is searchable.
    const searched = await action.handler(
      {
        method: 'crm.contacts.searchApi.doSearch',
        params: { query: 'newlead@northwind.example', limit: 10 },
      },
      ctx(),
    );
    const s = searched.data as { total: number; results: Array<{ id: string }> };
    assert.ok(
      s.results.some((r) => r.id === c.id),
      `created contact found via search (total=${s.total})`,
    );
  } finally {
    teardown();
  }
});

test('update deal stage (WRITE PATCH) → recomputes probability, persists', async () => {
  setup();
  try {
    await action.handler(
      {
        method: 'crm.deals.basicApi.update',
        args: ['40001', { properties: { dealstage: 'closedwon' } }],
      },
      ctx(),
    );
    const fetched = await action.handler({ method: 'crm.deals.basicApi.getById', args: ['40001'] }, ctx());
    const d = fetched.data as { properties: Record<string, string> };
    assert.equal(d.properties.dealstage, 'closedwon', 'stage persisted');
    assert.equal(d.properties.hs_deal_stage_probability, '1.0', 'probability recomputed');
  } finally {
    teardown();
  }
});

test('getById missing deal → real SDK surfaces a 404 ApiException', async () => {
  setup();
  try {
    await assert.rejects(
      () => action.handler({ method: 'crm.deals.basicApi.getById', args: ['99999999'] }, ctx()),
      /404|not found/i,
    );
  } finally {
    teardown();
  }
});

test('missing bearer → real SDK surfaces a 401', async () => {
  setup();
  try {
    await assert.rejects(
      () =>
        action.handler(
          { method: 'crm.contacts.basicApi.getPage' },
          { bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential: { access_token: '' } } as unknown as ConnectorActionContext,
        ),
      /missing access_token|401|authentication/i,
    );
  } finally {
    teardown();
  }
});
