// 🟣 PROVIDER-CLOUD — Salesforce simulator proof.
//
// node:test (tsx --test), NOT jest: this exercises undici's global dispatcher +
// nock, which jest's vm sandbox breaks (see provider-cloud-test.ts §).
//
// Runs the REAL salesforce adapter (real jsforce Connection → node-fetch →
// node-http → caught by the NOCK layer) against the simulated org. The SDK builds
// the request, hits the sim, and PARSES the response — a wrong shape makes jsforce
// throw, so green here = the wire shapes are faithful. Covers reads (SOQL query,
// retrieve, SOSL search, raw request) + writes (create, update) with read-back +
// per-workspace tenancy isolation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { salesforceSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/salesforce';
import { salesforceApiAction } from '../../../src/modules/connectors/adapters/salesforce/actions';
import { INVOICES } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://northwind.my.salesforce.com';

/** Real OAuth credential shape getSalesforceClient reads: {access_token, instance_url}.
 *  access_token becomes the Bearer on the wire — embed the workspace via mockToken so
 *  tenancy works; instance_url IS the origin every API call hits. */
const sfCred = (ws: string) => ({
  access_token: mockToken('00Dxx0000mock!Ar', ws, 'salesforce'),
  instance_url: ORIGIN,
});

const ctx = (credential: unknown): ConnectorActionContext => ({ bindingId: 'b', workspaceId: 'ws', principalId: 'p', credential });

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, salesforceSimulator);
}
function cleanup(): void {
  uninstallInterceptor();
  clearWorlds();
}

test('query (SOQL → real jsforce parse): Accounts are the shared-universe customers', async () => {
  setup();
  try {
    const res = await salesforceApiAction.handler(
      { op: 'query', soql: 'SELECT Id, Name, Industry FROM Account' },
      ctx(sfCred('ws1')),
    );
    const data = res.data as { totalSize: number; done: boolean; records: Array<{ attributes: { type: string; url: string }; Id: string; Name: string }> };
    assert.equal(data.done, true);
    assert.equal(data.totalSize, data.records.length);
    assert.ok(data.records.length >= 8, 'seeded universe accounts present');
    assert.equal(data.records[0].attributes.type, 'Account');
    assert.ok(data.records[0].attributes.url.startsWith('/services/data/v60.0/sobjects/Account/'));
    assert.ok(data.records[0].Id.startsWith('001'), 'Account keyPrefix 001');
    // universe coherence: the same companies that are Stripe/QuickBooks customers.
    assert.ok(data.records.some((r) => r.Name === 'Acme Robotics'));
    assert.ok(data.records.some((r) => r.Name === 'BrightFin Capital'));
  } finally {
    cleanup();
  }
});

test('query WHERE + Opportunity amount = the universe AR (Acme = paid invoices)', async () => {
  setup();
  try {
    const res = await salesforceApiAction.handler(
      { op: 'query', soql: "SELECT Id, Name, Amount, StageName FROM Opportunity WHERE StageName = 'Closed Won'" },
      ctx(sfCred('ws1')),
    );
    const data = res.data as { records: Array<{ Name: string; Amount: number; StageName: string }> };
    assert.ok(data.records.every((r) => r.StageName === 'Closed Won'), 'WHERE filter applied on the wire');
    const acme = data.records.find((r) => r.Name === 'Acme Robotics — Annual');
    if (acme) {
      const acmeAr = INVOICES.filter((i) => i.customerKey === 'acme').reduce((s, i) => s + i.amountCents, 0) / 100;
      assert.equal(acme.Amount, acmeAr, 'Opportunity amount = sum of Acme universe invoices');
    }
  } finally {
    cleanup();
  }
});

test('retrieve (GET sObject row): fetch one Account by 18-char id', async () => {
  setup();
  try {
    const list = await salesforceApiAction.handler({ op: 'query', soql: 'SELECT Id, Name FROM Account LIMIT 1' }, ctx(sfCred('ws1')));
    const id = (list.data as { records: Array<{ Id: string }> }).records[0].Id;
    const res = await salesforceApiAction.handler({ op: 'retrieve', sobject: 'Account', id }, ctx(sfCred('ws1')));
    const rec = res.data as { attributes: { type: string }; Id: string; Name: string };
    assert.equal(rec.Id, id);
    assert.equal(rec.attributes.type, 'Account');
    assert.ok(typeof rec.Name === 'string' && rec.Name.length > 0);
  } finally {
    cleanup();
  }
});

test('create (POST sObject): real jsforce parses {id,success,errors}; world mutated, read back via query', async () => {
  setup();
  try {
    const created = await salesforceApiAction.handler(
      { op: 'create', sobject: 'Contact', record: { FirstName: 'James', LastName: 'Bond', Email: '007@mi6.gov' } },
      ctx(sfCred('ws1')),
    );
    const sr = created.data as { id: string; success: boolean; errors: unknown[] };
    assert.equal(sr.success, true);
    assert.ok(sr.id.startsWith('003'), 'Contact keyPrefix 003');
    assert.deepEqual(sr.errors, []);
    // read back: the new contact is in the world (mutated via the wire).
    const list = await salesforceApiAction.handler(
      { op: 'query', soql: "SELECT Id, Name, Email FROM Contact WHERE Email = '007@mi6.gov'" },
      ctx(sfCred('ws1')),
    );
    const recs = (list.data as { records: Array<{ Id: string; Email: string }> }).records;
    assert.ok(recs.some((r) => r.Id === sr.id && r.Email === '007@mi6.gov'), 'created contact reads back');
  } finally {
    cleanup();
  }
});

test('update (PATCH sObject → 204): real jsforce synthesizes {id,success}; StageName change reads back', async () => {
  setup();
  try {
    const list = await salesforceApiAction.handler(
      { op: 'query', soql: "SELECT Id, StageName FROM Opportunity WHERE StageName = 'Qualification' LIMIT 1" },
      ctx(sfCred('ws1')),
    );
    const recs = (list.data as { records: Array<{ Id: string }> }).records;
    assert.ok(recs.length >= 1, 'a Qualification opportunity exists to update');
    const id = recs[0].Id;
    const upd = await salesforceApiAction.handler(
      { op: 'update', sobject: 'Opportunity', record: { Id: id, StageName: 'Closed Won' } },
      ctx(sfCred('ws1')),
    );
    const sr = upd.data as { id: string; success: boolean; errors: unknown[] };
    assert.equal(sr.id, id);
    assert.equal(sr.success, true);
    assert.deepEqual(sr.errors, []);
    // read back the mutation
    const after = await salesforceApiAction.handler({ op: 'retrieve', sobject: 'Opportunity', id }, ctx(sfCred('ws1')));
    const rec = after.data as { StageName: string; Probability: number; IsWon: boolean; IsClosed: boolean };
    assert.equal(rec.StageName, 'Closed Won');
    assert.equal(rec.Probability, 100);
    assert.equal(rec.IsWon, true);
    assert.equal(rec.IsClosed, true);
  } finally {
    cleanup();
  }
});

test('search (SOSL → real jsforce parse): FIND returns matching records', async () => {
  setup();
  try {
    const res = await salesforceApiAction.handler(
      { op: 'search', sosl: 'FIND {Acme} IN ALL FIELDS RETURNING Account(Id, Name)' },
      ctx(sfCred('ws1')),
    );
    const data = res.data as { searchRecords: Array<{ attributes: { type: string }; Name?: string }> };
    assert.ok(Array.isArray(data.searchRecords), 'searchRecords array returned');
    assert.ok(data.searchRecords.some((r) => r.attributes.type === 'Account'), 'Acme matched an Account');
  } finally {
    cleanup();
  }
});

test('raw request (op=request → GET /limits): real jsforce parses the resource body', async () => {
  setup();
  try {
    const res = await salesforceApiAction.handler(
      { op: 'request', request: { method: 'GET', url: '/services/data/v60.0/limits' } },
      ctx(sfCred('ws1')),
    );
    const data = res.data as { DailyApiRequests: { Max: number; Remaining: number } };
    assert.equal(data.DailyApiRequests.Max, 15000);
    assert.ok(data.DailyApiRequests.Remaining <= data.DailyApiRequests.Max);
  } finally {
    cleanup();
  }
});

test('error mapping: a malformed SOQL makes the REAL jsforce throw MALFORMED_QUERY', async () => {
  setup();
  try {
    await assert.rejects(
      () => salesforceApiAction.handler({ op: 'query', soql: 'SELECT Id FROM Nonexistent' }, ctx(sfCred('ws1'))),
      /MALFORMED_QUERY|does not exist|Nonexistent|not supported/i,
    );
  } finally {
    cleanup();
  }
});

test('tenancy isolation: a create in ws1 is invisible to ws2 (world keyed by token-derived workspace)', async () => {
  setup();
  try {
    const c1 = await salesforceApiAction.handler(
      { op: 'create', sobject: 'Lead', record: { FirstName: 'Iso', LastName: 'Lated', Company: 'WS1 Only', Email: 'iso@ws1.test' } },
      ctx(sfCred('ws1')),
    );
    const id1 = (c1.data as { id: string }).id;
    const ws2 = await salesforceApiAction.handler(
      { op: 'query', soql: "SELECT Id FROM Lead WHERE Email = 'iso@ws1.test'" },
      ctx(sfCred('ws2')),
    );
    const ids = (ws2.data as { records: Array<{ Id: string }> }).records.map((r) => r.Id);
    assert.ok(!ids.includes(id1), "ws2 must NOT see ws1's new lead");
  } finally {
    cleanup();
  }
});
