// 🟣 PROVIDER-CLOUD — Airtable simulator proof.
//
// Runs the REAL `airtable` SDK adapter (real base→table→record builder over
// node-fetch → caught by the nock layer, real JSON parse / AirtableError build)
// against the airtable simulator. The SDK throws on a wrong-shaped reply, so a
// green run is the correctness gate. Covers: list (read, universe-coherent),
// get (read), create + read-back (write mutates the world), update + read-back
// (write), delete + read-back (write), an unknown-record 404, and per-workspace
// tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/airtable-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { airtableSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/airtable';
import { airtableApiAction } from '../../../src/modules/connectors/adapters/airtable/actions';
import { INVOICES, CUSTOMERS } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.airtable.com';
const NORTHWIND = 'appNorthwind00000001';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { apiKey: mockToken('patMockToken', ws, 'airtable'), baseId: NORTHWIND },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, airtableSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type Norm = { id: string; fields: Record<string, unknown> };

test('list (read): the real SDK parses the records envelope; Invoices match the universe', async () => {
  setup();
  try {
    const res = await airtableApiAction.handler({ op: 'list', table: 'Invoices' }, ctx('ws1'));
    const rows = res.data as Norm[];
    assert.equal(rows.length, INVOICES.length, 'one record per canonical invoice');
    assert.ok(rows.every((r) => typeof r.id === 'string' && r.id.startsWith('rec')), 'real rec ids');
    // INV-2001 Acme amount (cents → dollars) matches the shared universe.
    const inv2001 = INVOICES.find((i) => i.number === 'INV-2001')!;
    const row = rows.find((r) => r.fields['Invoice #'] === 'INV-2001');
    assert.ok(row, 'INV-2001 present');
    assert.equal(row!.fields.Amount, inv2001.amountCents / 100, 'amount matches the universe invoice (dollars)');
    assert.equal(row!.fields.Customer, 'Acme Robotics');
  } finally {
    teardown();
  }
});

test('list (read): Customers table is universe-coherent', async () => {
  setup();
  try {
    const res = await airtableApiAction.handler({ op: 'list', table: 'Customers' }, ctx('ws1'));
    const rows = res.data as Norm[];
    assert.equal(rows.length, CUSTOMERS.length);
    const names = rows.map((r) => r.fields.Name);
    assert.ok(names.includes('Acme Robotics'), 'a shared-universe customer is present');
    assert.ok(names.includes('BrightFin Capital'));
  } finally {
    teardown();
  }
});

test('get (read): fetch one record by id returns its fields', async () => {
  setup();
  try {
    const list = (await airtableApiAction.handler({ op: 'list', table: 'Customers' }, ctx('ws1'))).data as Norm[];
    const target = list.find((r) => r.fields.Name === 'Acme Robotics')!;
    const got = (await airtableApiAction.handler({ op: 'get', table: 'Customers', record_id: target.id }, ctx('ws1'))).data as Norm;
    assert.equal(got.id, target.id);
    assert.equal(got.fields.Name, 'Acme Robotics');
    assert.equal(got.fields.Country, 'US');
  } finally {
    teardown();
  }
});

test('create (write): mutates the world; a follow-up list reads it back', async () => {
  setup();
  try {
    const created = (await airtableApiAction.handler(
      { op: 'create', table: 'Customers', fields: { Name: 'Quantum Foods', Status: 'Active', Country: 'US', Email: 'ap@quantumfoods.example' } },
      ctx('ws1'),
    )).data as Norm[];
    assert.equal(created.length, 1);
    assert.ok(created[0].id.startsWith('rec'), 'new record minted a rec id');
    assert.equal(created[0].fields.Name, 'Quantum Foods');

    // read it back through the real SDK
    const after = (await airtableApiAction.handler({ op: 'list', table: 'Customers' }, ctx('ws1'))).data as Norm[];
    assert.equal(after.length, CUSTOMERS.length + 1, 'world grew by one');
    assert.ok(after.some((r) => r.id === created[0].id && r.fields.Name === 'Quantum Foods'), 'created record reads back via the wire');
  } finally {
    teardown();
  }
});

test('create batch (write): two records at once', async () => {
  setup();
  try {
    const created = (await airtableApiAction.handler(
      { op: 'create', table: 'Deals', base_id: 'appSalesCRM00000001', records: [{ fields: { 'Deal Name': 'Quantum Q4', Amount: 9000 } }, { fields: { 'Deal Name': 'Initech Renewal', Amount: 5000 } }] },
      ctx('ws1'),
    )).data as Norm[];
    assert.equal(created.length, 2);
    assert.equal(created[0].fields['Deal Name'], 'Quantum Q4');
    assert.equal(created[1].fields['Deal Name'], 'Initech Renewal');
    assert.notEqual(created[0].id, created[1].id, 'distinct rec ids');
  } finally {
    teardown();
  }
});

test('update (write): PATCH-merges fields in place; read-back reflects only the change', async () => {
  setup();
  try {
    const list = (await airtableApiAction.handler({ op: 'list', table: 'Invoices' }, ctx('ws1'))).data as Norm[];
    const open = list.find((r) => r.fields['Invoice #'] === 'INV-2004')!;
    assert.equal(open.fields.Status, 'Open', 'precondition');

    const updated = (await airtableApiAction.handler(
      { op: 'update', table: 'Invoices', records: [{ id: open.id, fields: { Status: 'Paid' } }] },
      ctx('ws1'),
    )).data as Norm[];
    assert.equal(updated.length, 1);
    assert.equal(updated[0].id, open.id);
    assert.equal(updated[0].fields.Status, 'Paid');
    // Amount untouched (PATCH-merge, not replace).
    assert.equal(updated[0].fields['Invoice #'], 'INV-2004', 'unchanged fields persist');

    const reGet = (await airtableApiAction.handler({ op: 'get', table: 'Invoices', record_id: open.id }, ctx('ws1'))).data as Norm;
    assert.equal(reGet.fields.Status, 'Paid', 'mutation persisted in the world');
    assert.equal(reGet.fields['Invoice #'], 'INV-2004');
  } finally {
    teardown();
  }
});

test('delete (write): destroy by id removes it; list no longer returns it', async () => {
  setup();
  try {
    const created = (await airtableApiAction.handler(
      { op: 'create', table: 'Customers', fields: { Name: 'Ephemeral Co', Status: 'Active' } },
      ctx('ws1'),
    )).data as Norm[];
    const id = created[0].id;

    const del = (await airtableApiAction.handler({ op: 'delete', table: 'Customers', record_id: id }, ctx('ws1'))).data as Array<{ id: string }>;
    assert.equal(del.length, 1);
    assert.equal(del[0].id, id);

    const after = (await airtableApiAction.handler({ op: 'list', table: 'Customers' }, ctx('ws1'))).data as Norm[];
    assert.ok(!after.some((r) => r.id === id), 'deleted record is gone from the world');
  } finally {
    teardown();
  }
});

test('error mapping: get on an unknown record id makes the real SDK throw NOT_FOUND', async () => {
  setup();
  try {
    await assert.rejects(
      () => airtableApiAction.handler({ op: 'get', table: 'Customers', record_id: 'recDEADBEEF000000' }, ctx('ws1')),
      (err: Error & { error?: string; statusCode?: number }) => {
        assert.equal(err.error, 'NOT_FOUND', 'AirtableError code is NOT_FOUND');
        assert.equal(err.statusCode, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a record created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const created = (await airtableApiAction.handler(
      { op: 'create', table: 'Customers', fields: { Name: 'WS1 Secret Customer', Status: 'Active' } },
      ctx('ws1'),
    )).data as Norm[];
    const ws2 = (await airtableApiAction.handler({ op: 'list', table: 'Customers' }, ctx('ws2'))).data as Norm[];
    assert.ok(!ws2.some((r) => r.id === created[0].id), "ws2 must NOT see ws1's new record");
    assert.equal(ws2.length, CUSTOMERS.length, 'ws2 sees the pristine seeded set');
  } finally {
    teardown();
  }
});
