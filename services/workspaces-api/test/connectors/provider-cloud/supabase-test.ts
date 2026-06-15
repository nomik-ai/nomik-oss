// 🟣 PROVIDER-CLOUD — Supabase simulator proof.
//
// Runs the REAL @supabase/supabase-js (postgrest-js) adapter (real SDK, real
// service-role Bearer auth, real global-fetch transport → caught by the undici
// MockAgent, real JSON parse / PostgrestError build) against the supabase
// simulator. The SDK throws PostgrestError on a wrong-shaped reply, so a green run
// is the correctness gate. Covers: select (read, array), select+filter+order+limit,
// select .single() (singular object), select with embedded relation, insert + read-
// back (write), upsert merge (write), update + read-back (write), rpc (scalar +
// array), an undefined-table error (42P01), and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/supabase-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { supabaseSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/supabase';
import { supabaseQueryAction } from '../../../src/modules/connectors/adapters/supabase/actions';
import { INVOICES, CUSTOMERS } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://northwind.supabase.co';
const URL = 'https://northwind.supabase.co';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { url: URL, serviceRoleKey: mockToken('service_role_mock', ws, 'supabase') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, supabaseSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type Row = Record<string, unknown>;

test('select (read): the real SDK parses the PostgREST array; universe-coherent invoices present', async () => {
  setup();
  try {
    const res = await supabaseQueryAction.handler({ op: 'select', table: 'invoices' }, ctx('ws1'));
    const rows = res.data as Row[];
    assert.ok(Array.isArray(rows), 'select returns an array');
    assert.equal(rows.length, INVOICES.length, 'one row per canonical invoice');
    const inv2001 = rows.find((r) => r.number === 'INV-2001');
    assert.ok(inv2001, 'INV-2001 present');
    const expectedCents = INVOICES.find((i) => i.number === 'INV-2001')!.amountCents;
    assert.equal(inv2001!.amount_cents, expectedCents, 'amount matches the shared universe');
    assert.equal(inv2001!.customer, 'Acme Robotics', 'customer name matches the universe');
  } finally {
    teardown();
  }
});

test('select + filter + order + limit + projection: narrows to overdue invoices, ordered', async () => {
  setup();
  try {
    const res = await supabaseQueryAction.handler(
      {
        op: 'select',
        table: 'invoices',
        columns: 'number,customer,amount_cents,status',
        filters: [{ column: 'status', op: 'eq', value: 'overdue' }],
        order: { column: 'amount_cents', ascending: false },
        limit: 10,
      },
      ctx('ws1'),
    );
    const rows = res.data as Row[];
    const overdue = INVOICES.filter((i) => i.status === 'overdue');
    assert.equal(rows.length, overdue.length, 'filter narrows to overdue only');
    assert.ok(rows.every((r) => r.status === 'overdue'));
    // projection limited the columns
    assert.deepEqual(Object.keys(rows[0]).sort(), ['amount_cents', 'customer', 'number', 'status']);
    // ordered amount_cents desc
    for (let i = 1; i < rows.length; i++) {
      assert.ok(Number(rows[i - 1].amount_cents) >= Number(rows[i].amount_cents), 'sorted by amount desc');
    }
  } finally {
    teardown();
  }
});

test('select .single(): the SDK requests a singular object and parses one row', async () => {
  setup();
  try {
    const res = await supabaseQueryAction.handler(
      {
        op: 'select',
        table: 'invoices',
        filters: [{ column: 'number', op: 'eq', value: 'INV-2001' }],
        single: true,
      },
      ctx('ws1'),
    );
    const row = res.data as Row;
    assert.ok(!Array.isArray(row), 'single() returns a bare object, not an array');
    assert.equal(row.number, 'INV-2001');
    assert.equal(row.customer, 'Acme Robotics');
  } finally {
    teardown();
  }
});

test('select .single() with 0 rows makes the real SDK throw PGRST116', async () => {
  setup();
  try {
    await assert.rejects(
      () => supabaseQueryAction.handler(
        { op: 'select', table: 'invoices', filters: [{ column: 'number', op: 'eq', value: 'INV-NONE' }], single: true },
        ctx('ws1'),
      ),
      (err: Error) => {
        assert.match(err.message, /supabase select failed/);
        assert.match(err.message, /multiple \(or no\) rows returned|PGRST116|requires 1 row/);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('select with embedded relation: orders embed their user (FK to-one)', async () => {
  setup();
  try {
    const res = await supabaseQueryAction.handler(
      { op: 'select', table: 'orders', columns: 'id,status,total,user:users(full_name,email)', limit: 3 },
      ctx('ws1'),
    );
    const rows = res.data as Array<Row & { user: Row }>;
    assert.equal(rows.length, 3);
    assert.ok(rows[0].user && typeof rows[0].user === 'object', 'embedded user object present');
    assert.ok(typeof rows[0].user.full_name === 'string', 'user.full_name present');
  } finally {
    teardown();
  }
});

test('insert (write): mutates the world; a follow-up select reads it back', async () => {
  setup();
  try {
    const created = await supabaseQueryAction.handler(
      { op: 'insert', table: 'products', values: { name: 'Limited Hoodie', sku: 'HD-777', price: 58.0, stock: 25, category: 'apparel' } },
      ctx('ws1'),
    );
    const insertedRows = created.data as Row[];
    assert.ok(Array.isArray(insertedRows), 'insert returns an array (representation)');
    assert.equal(insertedRows.length, 1);
    const newId = insertedRows[0].id;
    assert.ok(newId !== undefined, 'pk minted');
    assert.equal(insertedRows[0].name, 'Limited Hoodie');

    // read back through the real SDK
    const readBack = await supabaseQueryAction.handler(
      { op: 'select', table: 'products', filters: [{ column: 'sku', op: 'eq', value: 'HD-777' }], single: true },
      ctx('ws1'),
    );
    const row = readBack.data as Row;
    assert.equal(row.id, newId, 'newly-inserted row reads back (world mutated via the wire)');
    assert.equal(row.price, 58.0);
  } finally {
    teardown();
  }
});

test('upsert (write): merges into an existing row on the primary key', async () => {
  setup();
  try {
    // product id 2 is the Ceramic Mug, stock 8 — upsert to restock.
    const upserted = await supabaseQueryAction.handler(
      { op: 'upsert', table: 'products', values: { id: 2, name: 'Ceramic Mug', sku: 'MG-014', price: 14.5, stock: 120, category: 'home' } },
      ctx('ws1'),
    );
    const rows = upserted.data as Row[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 2, 'merged in place, not a new row');
    assert.equal(rows[0].stock, 120);

    // there is still exactly one product with id 2
    const all = (await supabaseQueryAction.handler(
      { op: 'select', table: 'products', filters: [{ column: 'id', op: 'eq', value: 2 }] },
      ctx('ws1'),
    )).data as Row[];
    assert.equal(all.length, 1, 'upsert did not duplicate');
    assert.equal(all[0].stock, 120);
  } finally {
    teardown();
  }
});

test('update (write): patches rows by filter; read-back reflects the change', async () => {
  setup();
  try {
    const updated = await supabaseQueryAction.handler(
      { op: 'update', table: 'orders', values: { status: 'shipped' }, filters: [{ column: 'id', op: 'eq', value: 1005 }] },
      ctx('ws1'),
    );
    const rows = updated.data as Row[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'shipped');

    const readBack = (await supabaseQueryAction.handler(
      { op: 'select', table: 'orders', filters: [{ column: 'id', op: 'eq', value: 1005 }], single: true },
      ctx('ws1'),
    )).data as Row;
    assert.equal(readBack.status, 'shipped', 'update persisted in the world');
  } finally {
    teardown();
  }
});

test('delete (write): removes a row by filter; read-back is empty', async () => {
  setup();
  try {
    // insert a throwaway, then delete it.
    await supabaseQueryAction.handler(
      { op: 'insert', table: 'products', values: { name: 'Temp', sku: 'TMP-001', price: 1.0, stock: 1, category: 'temp' } },
      ctx('ws1'),
    );
    const removed = await supabaseQueryAction.handler(
      { op: 'delete', table: 'products', filters: [{ column: 'sku', op: 'eq', value: 'TMP-001' }] },
      ctx('ws1'),
    );
    const rows = removed.data as Row[];
    assert.equal(rows.length, 1, 'delete returns the removed row(s)');
    assert.equal(rows[0].sku, 'TMP-001');

    const after = (await supabaseQueryAction.handler(
      { op: 'select', table: 'products', filters: [{ column: 'sku', op: 'eq', value: 'TMP-001' }] },
      ctx('ws1'),
    )).data as Row[];
    assert.equal(after.length, 0, 'row is gone from the world');
  } finally {
    teardown();
  }
});

test('rpc (read): scalar count + monthly-revenue array parse through the real SDK', async () => {
  setup();
  try {
    const count = await supabaseQueryAction.handler({ op: 'rpc', fn: 'count_active_users' }, ctx('ws1'));
    assert.equal(typeof count.data, 'number', 'rpc scalar parses as a number');
    assert.ok((count.data as number) > 0);

    const revenue = await supabaseQueryAction.handler({ op: 'rpc', fn: 'get_revenue_by_month' }, ctx('ws1'));
    const months = revenue.data as Array<{ month: string; revenue: number }>;
    assert.ok(Array.isArray(months) && months.length > 0, 'rpc set-returning fn parses as an array');
    assert.ok(typeof months[0].month === 'string' && typeof months[0].revenue === 'number');
  } finally {
    teardown();
  }
});

test('error mapping: select on an unknown table makes the real SDK throw (42P01)', async () => {
  setup();
  try {
    await assert.rejects(
      () => supabaseQueryAction.handler({ op: 'select', table: 'nonexistent_table' }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /supabase select failed/);
        assert.match(err.message, /does not exist/);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a product inserted in ws1 is invisible to ws2', async () => {
  setup();
  try {
    await supabaseQueryAction.handler(
      { op: 'insert', table: 'products', values: { name: 'WS1 Secret', sku: 'WS1-001', price: 9.0, stock: 1, category: 'secret' } },
      ctx('ws1'),
    );
    const ws2 = (await supabaseQueryAction.handler(
      { op: 'select', table: 'products', filters: [{ column: 'sku', op: 'eq', value: 'WS1-001' }] },
      ctx('ws2'),
    )).data as Row[];
    assert.equal(ws2.length, 0, "ws2 must NOT see ws1's new row");

    // universe coherence sanity: ws2 still has the seeded customers
    const cust = (await supabaseQueryAction.handler({ op: 'select', table: 'customers' }, ctx('ws2'))).data as Row[];
    assert.equal(cust.length, CUSTOMERS.length, 'ws2 has the seeded universe customers');
  } finally {
    teardown();
  }
});
