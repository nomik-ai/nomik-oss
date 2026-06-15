#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — bespoke passthrough wiring tests.
//
// Linear (GraphQL), Supabase (query-builder), Salesforce (jsforce Connection),
// and Airtable (base→table→record builder) don't fit flat method-dispatch, so
// each exposes an op/query-shaped passthrough. These tests verify the wiring at
// the SDK seam: the right call is made and the payload is returned.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';
import { linearActions } from '../../src/modules/connectors/adapters/linear/actions';
import { __setLinearClientFactory } from '../../src/modules/connectors/adapters/linear/client';
import { supabaseActions } from '../../src/modules/connectors/adapters/supabase/actions';
import { __setSupabaseClientFactory } from '../../src/modules/connectors/adapters/supabase/client';
import { salesforceActions } from '../../src/modules/connectors/adapters/salesforce/actions';
import { __setSalesforceClientFactory } from '../../src/modules/connectors/adapters/salesforce/client';
import { airtableActions } from '../../src/modules/connectors/adapters/airtable/actions';
import { __setAirtableClientFactory } from '../../src/modules/connectors/adapters/airtable/client';

const ctx = (credential: unknown): ConnectorActionContext =>
  ({ bindingId: 'b', workspaceId: 'w', principalId: 'p', credential });

// ── Linear (GraphQL) ──────────────────────────────────────────────────────────

test('linear: one action named "graphql"', () => {
  assert.equal(linearActions.length, 1);
  assert.equal(linearActions[0].name, 'graphql');
});

test('linear: rawRequest runs the document + unwraps .data', async () => {
  let seen: any;
  __setLinearClientFactory(() => ({ client: { rawRequest: (q: string, v: unknown) => { seen = { q, v }; return { data: { issues: { nodes: [] } } }; } } }) as any);
  try {
    const out = await linearActions[0].handler({ query: 'query { issues { nodes { id } } }', variables: { x: 1 } }, ctx({ access_token: 't' }));
    assert.match(seen.q, /issues/);
    assert.deepEqual(seen.v, { x: 1 });
    assert.deepEqual(out.data, { issues: { nodes: [] } });
  } finally { __setLinearClientFactory(null); }
});

// ── Supabase (query-builder) ────────────────────────────────────────────────

function supabaseStub(result: { data: unknown; error: unknown }, log: string[]) {
  const builder: any = {};
  for (const m of ['select', 'insert', 'update', 'upsert', 'delete', 'filter', 'order', 'limit', 'single']) {
    builder[m] = (...a: unknown[]) => { log.push(`${m}(${JSON.stringify(a)})`); return builder; };
  }
  builder.then = (resolve: (v: unknown) => void) => resolve(result);
  return { from: (t: string) => { log.push(`from(${t})`); return builder; }, rpc: (fn: string, args: unknown) => { log.push(`rpc(${fn},${JSON.stringify(args)})`); return builder; } };
}

test('supabase: select builds from→select→filter and returns data', async () => {
  const log: string[] = [];
  __setSupabaseClientFactory(() => supabaseStub({ data: [{ id: 1 }], error: null }, log) as any);
  try {
    const out = await supabaseActions[0].handler(
      { op: 'select', table: 'orders', columns: 'id', filters: [{ column: 'status', op: 'eq', value: 'paid' }], limit: 10 },
      ctx({ url: 'https://x.supabase.co', serviceRoleKey: 'k' }),
    );
    assert.ok(log.includes('from(orders)'));
    assert.ok(log.some((l) => l.startsWith('select')));
    assert.ok(log.some((l) => l.startsWith('filter')));
    assert.deepEqual(out.data, [{ id: 1 }]);
  } finally { __setSupabaseClientFactory(null); }
});

test('supabase: error envelope throws', async () => {
  __setSupabaseClientFactory(() => supabaseStub({ data: null, error: { message: 'permission denied' } }, []) as any);
  try {
    await assert.rejects(
      () => supabaseActions[0].handler({ op: 'select', table: 't' }, ctx({ url: 'u', serviceRoleKey: 'k' })),
      /permission denied/,
    );
  } finally { __setSupabaseClientFactory(null); }
});

test('supabase: rpc dispatches the function', async () => {
  const log: string[] = [];
  __setSupabaseClientFactory(() => supabaseStub({ data: 42, error: null }, log) as any);
  try {
    const out = await supabaseActions[0].handler({ op: 'rpc', fn: 'revenue', args: { m: '2026-05' } }, ctx({ url: 'u', serviceRoleKey: 'k' }));
    assert.ok(log.some((l) => l.startsWith('rpc(revenue')));
    assert.equal(out.data, 42);
  } finally { __setSupabaseClientFactory(null); }
});

// ── Salesforce (jsforce) ──────────────────────────────────────────────────────

test('salesforce: SOQL query + sObject create + raw request', async () => {
  const log: string[] = [];
  __setSalesforceClientFactory(() => ({
    query: async (soql: string) => { log.push(`query:${soql}`); return { records: [{ Id: '1' }], totalSize: 1 }; },
    sobject: (n: string) => ({ create: async (r: unknown) => { log.push(`create:${n}:${JSON.stringify(r)}`); return { id: '001', success: true }; } }),
    request: async (o: unknown) => { log.push(`request:${JSON.stringify(o)}`); return { limits: {} }; },
  }) as any);
  try {
    const cred = { access_token: 't', instance_url: 'https://x.my.salesforce.com' };
    const q = await salesforceActions[0].handler({ op: 'query', soql: 'SELECT Id FROM Account' }, ctx(cred));
    assert.deepEqual((q.data as any).records, [{ Id: '1' }]);
    const c = await salesforceActions[0].handler({ op: 'create', sobject: 'Contact', record: { LastName: 'Bond' } }, ctx(cred));
    assert.equal((c.data as any).id, '001');
    const r = await salesforceActions[0].handler({ op: 'request', request: { method: 'GET', url: '/services/data/v60.0/limits' } }, ctx(cred));
    assert.ok((r.data as any).limits);
    assert.ok(log.some((l) => l.startsWith('query:')) && log.some((l) => l.startsWith('create:Contact')) && log.some((l) => l.startsWith('request:')));
  } finally { __setSalesforceClientFactory(null); }
});

// ── Airtable (base→table builder) ────────────────────────────────────────────

test('airtable: list + create normalize to {id, fields}', async () => {
  const table = {
    select: () => ({ all: async () => [{ id: 'rec1', fields: { Name: 'A' } }] }),
    create: async (_p: unknown) => [{ id: 'recNew', fields: { Name: 'B' } }],
  };
  // factory(apiKey) → Airtable; .base(id) → base function; base(table) → table client
  __setAirtableClientFactory(() => ({ base: (_id: string) => (_t: string) => table }) as any);
  try {
    const cred = { apiKey: 'pat', baseId: 'app1' };
    const list = await airtableActions[0].handler({ op: 'list', table: 'Tasks' }, ctx(cred));
    assert.deepEqual(list.data, [{ id: 'rec1', fields: { Name: 'A' } }]);
    const created = await airtableActions[0].handler({ op: 'create', table: 'Tasks', fields: { Name: 'B' } }, ctx(cred));
    assert.deepEqual(created.data, [{ id: 'recNew', fields: { Name: 'B' } }]);
  } finally { __setAirtableClientFactory(null); }
});

test('airtable: missing base_id (no default) throws', async () => {
  __setAirtableClientFactory(() => ({ base: () => () => ({}) }) as any);
  try {
    await assert.rejects(
      () => airtableActions[0].handler({ op: 'list', table: 'T' }, ctx({ apiKey: 'pat' })),
      /base_id required/,
    );
  } finally { __setAirtableClientFactory(null); }
});
