// 🟣 PROVIDER-CLOUD — Notion simulator proof.
//
// Runs the REAL @notionhq/client adapter (real SDK, real Bearer auth, real fetch
// transport → caught by the undici MockAgent, real JSON parse / error build)
// against the notion simulator. The SDK throws on a wrong-shaped reply, so a green
// run is the correctness gate. Covers: search (read), databases.retrieve +
// dataSources.query (read), pages.create + read-back (write), blocks.children.append
// + read-back (write), users.me / users.list, an unmodelled-route 404, and
// per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/notion-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { notionSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/notion';
import { notionApiAction } from '../../../src/modules/connectors/adapters/notion/actions';
import { INVOICES } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.notion.com';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { access_token: mockToken('secret_mock', ws, 'notion') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, notionSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

type ListEnvelope = { object: string; results: Array<Record<string, unknown>>; has_more: boolean; type: string };

test('search (read): the real SDK parses the list envelope; universe-coherent databases present', async () => {
  setup();
  try {
    const res = await notionApiAction.handler({ method: 'search', params: {} }, ctx('ws1'));
    const data = res.data as ListEnvelope;
    assert.equal(data.object, 'list');
    assert.equal(data.type, 'page_or_database');
    assert.equal(data.has_more, false);
    // Customers + Accounts Receivable + Product Roadmap databases are seeded.
    const dbTitles = data.results
      .filter((r) => r.object === 'database')
      .map((r) => {
        const title = r.title as Array<{ plain_text?: string }>;
        return title[0]?.plain_text;
      });
    assert.ok(dbTitles.includes('Accounts Receivable'), 'AR database surfaces in search');
    assert.ok(dbTitles.includes('Customers'), 'Customers database surfaces in search');
  } finally {
    teardown();
  }
});

test('search filtered to pages + query term: matches a wiki page by title', async () => {
  setup();
  try {
    const res = await notionApiAction.handler(
      { method: 'search', params: { query: 'Launch Plan', filter: { property: 'object', value: 'page' } } },
      ctx('ws1'),
    );
    const data = res.data as ListEnvelope;
    assert.ok(data.results.length > 0, 'at least one page matches "Launch Plan"');
    assert.ok(data.results.every((r) => r.object === 'page'), 'object filter limits to pages');
    const titles = data.results.map((r) => {
      const props = r.properties as Record<string, { title?: Array<{ plain_text?: string }> }>;
      return props.Name?.title?.[0]?.plain_text;
    });
    assert.ok(titles.includes('Q3 Launch Plan'));
  } finally {
    teardown();
  }
});

test('databases.retrieve + dataSources.query (read): AR ledger reads back the canonical INV amounts', async () => {
  setup();
  try {
    // 1) find the AR database via search
    const search = (await notionApiAction.handler({ method: 'search', params: { filter: { property: 'object', value: 'database' } } }, ctx('ws1'))).data as ListEnvelope;
    const arDb = search.results.find((r) => {
      const t = r.title as Array<{ plain_text?: string }>;
      return t[0]?.plain_text === 'Accounts Receivable';
    });
    assert.ok(arDb, 'AR database found');

    // 2) retrieve the database → get its data_source id
    const dbRes = (await notionApiAction.handler({ method: 'databases.retrieve', params: { database_id: arDb!.id as string } }, ctx('ws1'))).data as {
      object: string;
      data_sources: Array<{ id: string; name: string }>;
      properties: Record<string, unknown>;
    };
    assert.equal(dbRes.object, 'database');
    assert.ok(Array.isArray(dbRes.data_sources) && dbRes.data_sources.length === 1, 'database carries its data source');
    const dsId = dbRes.data_sources[0].id;

    // 3) query the data source → rows == the canonical AR ledger
    const q = (await notionApiAction.handler({ method: 'dataSources.query', params: { data_source_id: dsId } }, ctx('ws1'))).data as ListEnvelope;
    assert.equal(q.object, 'list');
    assert.equal(q.results.length, INVOICES.length, 'one row per canonical invoice');
    // INV-2001 Acme amount (cents → dollars) matches the universe.
    const inv2001Cents = INVOICES.find((i) => i.number === 'INV-2001')!.amountCents;
    const row = q.results.find((r) => {
      const props = r.properties as Record<string, { title?: Array<{ plain_text?: string }> }>;
      return props['Invoice #']?.title?.[0]?.plain_text === 'INV-2001';
    });
    assert.ok(row, 'INV-2001 row present');
    const amount = (row!.properties as Record<string, { number?: number }>).Amount.number;
    assert.equal(amount, inv2001Cents / 100, 'AR amount matches the universe invoice (dollars)');
  } finally {
    teardown();
  }
});

test('dataSources.query with a status filter narrows to overdue invoices', async () => {
  setup();
  try {
    const search = (await notionApiAction.handler({ method: 'search', params: { filter: { property: 'object', value: 'database' } } }, ctx('ws1'))).data as ListEnvelope;
    const arDb = search.results.find((r) => (r.title as Array<{ plain_text?: string }>)[0]?.plain_text === 'Accounts Receivable')!;
    const dbRes = (await notionApiAction.handler({ method: 'databases.retrieve', params: { database_id: arDb.id as string } }, ctx('ws1'))).data as { data_sources: Array<{ id: string }> };
    const dsId = dbRes.data_sources[0].id;
    const q = (await notionApiAction.handler(
      { method: 'dataSources.query', params: { data_source_id: dsId, filter: { property: 'Status', status: { equals: 'Overdue' } } } },
      ctx('ws1'),
    )).data as ListEnvelope;
    const overdueCount = INVOICES.filter((i) => i.status === 'overdue').length;
    assert.equal(q.results.length, overdueCount, 'filter narrows to overdue rows only');
  } finally {
    teardown();
  }
});

test('pages.create (write): mutates the world; a follow-up search reads it back', async () => {
  setup();
  try {
    const created = (await notionApiAction.handler(
      {
        method: 'pages.create',
        params: {
          parent: { type: 'workspace', workspace: true },
          properties: { Name: { title: [{ text: { content: 'Launch Retrospective' } }] } },
        },
      },
      ctx('ws1'),
    )).data as { object: string; id: string; properties: Record<string, { title?: Array<{ plain_text?: string }> }> };
    assert.equal(created.object, 'page');
    assert.equal(created.properties.Name.title?.[0]?.plain_text, 'Launch Retrospective');

    // read it back through the real SDK via search
    const search = (await notionApiAction.handler({ method: 'search', params: { query: 'Launch Retrospective' } }, ctx('ws1'))).data as ListEnvelope;
    const ids = search.results.map((r) => r.id);
    assert.ok(ids.includes(created.id), 'newly-created page present in search (world mutated via the wire)');

    // and via pages.retrieve
    const got = (await notionApiAction.handler({ method: 'pages.retrieve', params: { page_id: created.id } }, ctx('ws1'))).data as { id: string };
    assert.equal(got.id, created.id);
  } finally {
    teardown();
  }
});

test('blocks.children.append (write): appends text; search reads it back in the body', async () => {
  setup();
  try {
    // create a page to append to
    const page = (await notionApiAction.handler(
      { method: 'pages.create', params: { properties: { Name: { title: [{ text: { content: 'Meeting Notes 2026-06' } }] } } } },
      ctx('ws1'),
    )).data as { id: string };

    const appended = (await notionApiAction.handler(
      {
        method: 'blocks.children.append',
        params: {
          block_id: page.id,
          children: [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'Decision: ship the connector simulator framework.' } }] } }],
        },
      },
      ctx('ws1'),
    )).data as ListEnvelope;
    assert.equal(appended.object, 'list');
    assert.equal(appended.type, 'block');
    assert.equal(appended.results[0].object, 'block');

    // the appended text is now part of the page body → searchable
    const search = (await notionApiAction.handler({ method: 'search', params: { query: 'ship the connector simulator framework' } }, ctx('ws1'))).data as ListEnvelope;
    assert.ok(search.results.some((r) => r.id === page.id), 'append mutated the page body; search finds it');
  } finally {
    teardown();
  }
});

test('users.me + users.list (read): real SDK parses the bot user and the member list', async () => {
  setup();
  try {
    const me = (await notionApiAction.handler({ method: 'users.me', params: {} }, ctx('ws1'))).data as { object: string; type: string; bot?: unknown };
    assert.equal(me.object, 'user');
    assert.equal(me.type, 'bot');
    assert.ok(me.bot, 'me is the integration bot');

    const list = (await notionApiAction.handler({ method: 'users.list', params: {} }, ctx('ws1'))).data as ListEnvelope;
    assert.equal(list.object, 'list');
    assert.equal(list.type, 'user');
    const names = list.results.map((r) => r.name);
    assert.ok(names.includes('Jordan Lee'), 'a Northwind person is in the user list');
  } finally {
    teardown();
  }
});

test('error mapping: pages.retrieve on an unknown id makes the real SDK throw object_not_found', async () => {
  setup();
  try {
    await assert.rejects(
      () => notionApiAction.handler({ method: 'pages.retrieve', params: { page_id: '00000000-0000-4000-a000-000000000000' } }, ctx('ws1')),
      (err: Error) => {
        assert.match(err.message, /Could not find page with ID/);
        // The real APIResponseError carries the parsed Notion code.
        assert.equal((err as unknown as { code?: string }).code, 'object_not_found');
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a page created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const created = (await notionApiAction.handler(
      { method: 'pages.create', params: { properties: { Name: { title: [{ text: { content: 'WS1 Secret Plan' } }] } } } },
      ctx('ws1'),
    )).data as { id: string };
    const ws2 = (await notionApiAction.handler({ method: 'search', params: { query: 'WS1 Secret Plan' } }, ctx('ws2'))).data as ListEnvelope;
    assert.ok(!ws2.results.some((r) => r.id === created.id), 'ws2 must NOT see ws1\'s new page');
  } finally {
    teardown();
  }
});
