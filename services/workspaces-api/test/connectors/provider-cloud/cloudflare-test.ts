// 🟣 PROVIDER-CLOUD — Cloudflare simulator proof.
//
// Runs the REAL cloudflare adapter (adapters/cloudflare — raw fetch REST passthrough
// against api.cloudflare.com/client/v4, Bearer auth, the {success,errors,result}
// envelope handled by parseCfResponse which THROWS on a wrong shape) against the
// cloudflare simulator. A green run is the correctness gate: the real client parses
// every reply. Covers list zones / get zone / list+get DNS (reads), create + update +
// delete DNS records (writes, read-back), list Workers + deploy a Worker (write,
// read-back), list KV namespaces, an error route (1003 / 81044), and per-workspace
// tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/cloudflare-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import {
  cloudflareSimulator,
  CF_ACCOUNT_ID,
  CF_ACME_ZONE_ID,
  CF_NORTHWIND_ZONE_ID,
} from '../../../src/modules/connectors/provider-cloud/simulators/cloudflare';
import { cloudflareRequestAction } from '../../../src/modules/connectors/adapters/cloudflare/actions';
import { OUR_COMPANY } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.cloudflare.com';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { apiToken: mockToken('cf_token', ws, 'cloudflare'), accountId: CF_ACCOUNT_ID, zoneId: CF_ACME_ZONE_ID },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, cloudflareSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

interface CfEnvelope<T> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: unknown[];
  result: T;
  result_info?: { page: number; per_page: number; count: number; total_count: number; total_pages: number };
}
type Zone = { id: string; name: string; status: string; account: { id: string; name: string }; plan: { id: string; name: string } };
type DnsRecord = { id: string; zone_id: string; zone_name: string; type: string; name: string; content: string; proxied: boolean; proxiable: boolean; ttl: number; comment: string | null };
type Worker = { id: string; etag: string; usage_model: string; routes: Array<{ pattern: string }> };
type KvNs = { id: string; title: string; supports_url_encoding: boolean };

const call = (input: { path: string; method?: string; query?: Record<string, string | number | boolean>; body?: unknown }, ws = 'ws1') =>
  cloudflareRequestAction.handler(input, ctx(ws));

test('list zones (read): real adapter parses the v4 list envelope; universe zones present', async () => {
  setup();
  try {
    const res = await call({ path: '/zones' });
    const env = res.data as CfEnvelope<Zone[]>;
    assert.equal(env.success, true);
    assert.ok(Array.isArray(env.result), 'result is the zone array');
    assert.ok(env.result_info, 'list carries result_info');
    assert.equal(env.result_info!.page, 1);
    const names = env.result.map((z) => z.name);
    // The shared universe: OUR company domain + a managed customer domain are zones.
    assert.ok(names.includes(OUR_COMPANY.domain), 'northwind.example is a zone');
    assert.ok(names.includes('acme.io'), 'managed customer acme.io is a zone');
    // Account is coherent across every zone.
    assert.ok(env.result.every((z) => z.account.id === CF_ACCOUNT_ID), 'all zones on OUR account');
  } finally {
    teardown();
  }
});

test('list zones filtered by name + get zone by id (read)', async () => {
  setup();
  try {
    const filtered = (await call({ path: '/zones', query: { name: 'acme.com' } })).data as CfEnvelope<Zone[]>;
    assert.equal(filtered.result.length, 1, 'name filter narrows to acme.com');
    assert.equal(filtered.result[0].id, CF_ACME_ZONE_ID);

    const one = (await call({ path: `/zones/${CF_ACME_ZONE_ID}` })).data as CfEnvelope<Zone>;
    assert.equal(one.result.id, CF_ACME_ZONE_ID);
    assert.equal(one.result.name, 'acme.com');
    assert.equal(one.result.status, 'active');
  } finally {
    teardown();
  }
});

test('list DNS records for a zone (read): seeded apex A record is present', async () => {
  setup();
  try {
    const env = (await call({ path: `/zones/${CF_NORTHWIND_ZONE_ID}/dns_records` })).data as CfEnvelope<DnsRecord[]>;
    assert.equal(env.success, true);
    assert.ok(env.result.length >= 4, 'northwind zone has its seeded records');
    const apex = env.result.find((r) => r.type === 'A' && r.name === OUR_COMPANY.domain);
    assert.ok(apex, 'apex A record present');
    assert.equal(apex!.content, '198.51.100.20');
    assert.ok(env.result.every((r) => r.zone_id === CF_NORTHWIND_ZONE_ID), 'all records scoped to the zone');

    // type filter
    const txt = (await call({ path: `/zones/${CF_NORTHWIND_ZONE_ID}/dns_records`, query: { type: 'TXT' } })).data as CfEnvelope<DnsRecord[]>;
    assert.ok(txt.result.length >= 1 && txt.result.every((r) => r.type === 'TXT'), 'type filter applied');
  } finally {
    teardown();
  }
});

test('create DNS record (write): mutates the world; a follow-up list + get reads it back', async () => {
  setup();
  try {
    const created = (await call({
      path: `/zones/${CF_ACME_ZONE_ID}/dns_records`,
      method: 'POST',
      body: { type: 'A', name: 'sim-test.acme.com', content: '203.0.113.99', ttl: 120, proxied: true, comment: 'created by sim test' },
    })).data as CfEnvelope<DnsRecord>;
    assert.equal(created.success, true);
    assert.equal(created.result.type, 'A');
    assert.equal(created.result.name, 'sim-test.acme.com');
    assert.equal(created.result.content, '203.0.113.99');
    assert.equal(created.result.proxied, true, 'A record is proxiable → proxied honored');
    assert.equal(created.result.zone_id, CF_ACME_ZONE_ID);
    assert.match(created.result.id, /^[0-9a-f]{32}$/, 'real 32-hex record id');
    const newId = created.result.id;

    // read it back via list
    const list = (await call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records`, query: { name: 'sim-test.acme.com' } })).data as CfEnvelope<DnsRecord[]>;
    assert.ok(list.result.some((r) => r.id === newId), 'created record visible in list (world mutated via the wire)');

    // read it back via get-by-id
    const got = (await call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records/${newId}` })).data as CfEnvelope<DnsRecord>;
    assert.equal(got.result.id, newId);
    assert.equal(got.result.content, '203.0.113.99');
  } finally {
    teardown();
  }
});

test('update DNS record (write): PATCH changes content; read-back reflects it', async () => {
  setup();
  try {
    const created = (await call({
      path: `/zones/${CF_ACME_ZONE_ID}/dns_records`,
      method: 'POST',
      body: { type: 'A', name: 'mutable.acme.com', content: '203.0.113.1' },
    })).data as CfEnvelope<DnsRecord>;
    const id = created.result.id;

    const updated = (await call({
      path: `/zones/${CF_ACME_ZONE_ID}/dns_records/${id}`,
      method: 'PATCH',
      body: { content: '203.0.113.250', comment: 'repointed' },
    })).data as CfEnvelope<DnsRecord>;
    assert.equal(updated.result.content, '203.0.113.250');
    assert.equal(updated.result.comment, 'repointed');

    const got = (await call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records/${id}` })).data as CfEnvelope<DnsRecord>;
    assert.equal(got.result.content, '203.0.113.250', 'update persisted in the world');
  } finally {
    teardown();
  }
});

test('delete DNS record (write): DELETE returns { id }; record is gone on read-back', async () => {
  setup();
  try {
    const created = (await call({
      path: `/zones/${CF_ACME_ZONE_ID}/dns_records`,
      method: 'POST',
      body: { type: 'TXT', name: 'ephemeral.acme.com', content: 'delete-me' },
    })).data as CfEnvelope<DnsRecord>;
    const id = created.result.id;

    const del = (await call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records/${id}`, method: 'DELETE' })).data as CfEnvelope<{ id: string }>;
    assert.equal(del.success, true);
    assert.equal(del.result.id, id, 'delete returns the record id only');

    // get-by-id now throws (81044) because the record is gone.
    await assert.rejects(
      () => call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records/${id}` }),
      (err: Error) => {
        assert.match(err.message, /81044/);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('list Workers + deploy a Worker (write): real adapter parses both; deploy reads back', async () => {
  setup();
  try {
    const list = (await call({ path: `/accounts/${CF_ACCOUNT_ID}/workers/scripts` })).data as CfEnvelope<Worker[]>;
    assert.equal(list.success, true);
    const ids = list.result.map((s) => s.id);
    assert.ok(ids.includes('api-router'), 'seeded worker present');

    const deployed = (await call({
      path: `/accounts/${CF_ACCOUNT_ID}/workers/scripts/sim-new-worker`,
      method: 'PUT',
      body: { main_module: 'worker.js' },
    })).data as CfEnvelope<Worker>;
    assert.equal(deployed.success, true);
    assert.equal(deployed.result.id, 'sim-new-worker');
    assert.match(deployed.result.etag, /^[0-9a-f]{32}$/);

    // read it back
    const after = (await call({ path: `/accounts/${CF_ACCOUNT_ID}/workers/scripts` })).data as CfEnvelope<Worker[]>;
    assert.ok(after.result.some((s) => s.id === 'sim-new-worker'), 'deployed worker now in the list (world mutated)');
  } finally {
    teardown();
  }
});

test('list KV namespaces (read): real adapter parses the v4 list envelope', async () => {
  setup();
  try {
    const env = (await call({ path: `/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces` })).data as CfEnvelope<KvNs[]>;
    assert.equal(env.success, true);
    assert.ok(env.result_info, 'list carries result_info');
    const titles = env.result.map((n) => n.title);
    assert.ok(titles.includes('session-cache'), 'seeded KV namespace present');
    assert.ok(env.result.every((n) => /^[0-9a-f]{32}$/.test(n.id)), 'real 32-hex namespace ids');
  } finally {
    teardown();
  }
});

test('error mapping: list DNS for an unknown zone makes the real adapter throw 1003', async () => {
  setup();
  try {
    await assert.rejects(
      () => call({ path: '/zones/ffffffffffffffffffffffffffffffff/dns_records' }),
      (err: Error) => {
        assert.match(err.message, /1003/);
        assert.match(err.message, /Invalid or missing zone id/);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a DNS record created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const created = (await call({
      path: `/zones/${CF_ACME_ZONE_ID}/dns_records`,
      method: 'POST',
      body: { type: 'A', name: 'ws1-secret.acme.com', content: '10.0.0.1' },
    }, 'ws1')).data as CfEnvelope<DnsRecord>;
    const id = created.result.id;

    const ws2 = (await call({ path: `/zones/${CF_ACME_ZONE_ID}/dns_records`, query: { name: 'ws1-secret.acme.com' } }, 'ws2')).data as CfEnvelope<DnsRecord[]>;
    assert.ok(!ws2.result.some((r) => r.id === id), 'ws2 must NOT see ws1\'s new record');
  } finally {
    teardown();
  }
});
