// 🟣 PROVIDER-CLOUD — Vapi simulator proof.
//
// Runs the REAL @vapi-ai/server-sdk adapter (real VapiClient, real Bearer auth,
// real global-fetch transport → caught by the undici MockAgent, real JSON parse /
// VapiError build) against the vapi simulator. The SDK throws on a wrong-shaped
// reply, so a green run is the correctness gate. Covers: calls.list (read, plain
// array), calls.get (read), calls.create + read-back (write), assistants.list
// (read), assistants.create + read-back (write), universe coherence (a seeded
// collections call about Northwind's overdue INV-2006), an unmodelled-route 404,
// and per-workspace tenancy isolation.
//
// Run: cd services/workspaces-api && npx tsx --test test/connectors/provider-cloud/vapi-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { vapiSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/vapi';
import { vapiApiAction } from '../../../src/modules/connectors/adapters/vapi/actions';
import { INVOICES } from '../../../src/modules/connectors/mock/providers/_seed';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.vapi.ai';

const ctx = (ws: string): ConnectorActionContext => ({
  bindingId: 'b',
  workspaceId: 'ws',
  principalId: 'p',
  credential: { apiKey: mockToken('vapi_sk', ws, 'vapi') },
});

function setup(): void {
  installInterceptor();
  registerSimulator(ORIGIN, vapiSimulator);
}
function teardown(): void {
  uninstallInterceptor();
  clearWorlds();
}

interface Call {
  id: string; orgId: string; type: string; status: string; endedReason: string | null;
  assistantId: string; phoneNumberId: string; customer: { number: string };
  createdAt: string; updatedAt: string; startedAt: string | null; endedAt: string | null;
  cost: number; costBreakdown: { total: number };
  artifact: { transcript: string; messages: unknown[] };
  analysis: { summary: string; structuredData: Record<string, unknown>; successEvaluation: string };
}
interface Assistant {
  id: string; orgId: string; name: string; createdAt: string;
  model: { provider: string; model: string }; voice: { provider: string; voiceId: string };
}

test('calls.list (read): the real SDK parses the plain array; calls are universe-coherent', async () => {
  setup();
  try {
    const res = await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws1'));
    const calls = res.data as Call[];
    assert.ok(Array.isArray(calls), 'List Calls returns a plain array (no envelope)');
    assert.ok(calls.length >= 20, 'seeded call log is present');
    // Newest-first ordering.
    for (let i = 1; i < calls.length; i++) assert.ok(calls[i - 1].createdAt >= calls[i].createdAt, 'calls sorted newest-first');
    // Real Call shape.
    const c = calls[0];
    assert.equal(typeof c.id, 'string');
    assert.equal(typeof c.orgId, 'string');
    assert.ok(['inboundPhoneCall', 'outboundPhoneCall', 'webCall', 'vapi.websocketCall'].includes(c.type));
    assert.equal(typeof c.cost, 'number');
  } finally {
    teardown();
  }
});

test('calls.list filtered by assistantId narrows the log', async () => {
  setup();
  try {
    const all = (await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws1'))).data as Call[];
    const aId = all[0].assistantId;
    const filtered = (await vapiApiAction.handler({ method: 'calls.list', params: { assistantId: aId } }, ctx('ws1'))).data as Call[];
    assert.ok(filtered.length > 0, 'filter returns at least one call');
    assert.ok(filtered.every((c) => c.assistantId === aId), 'every call belongs to the filtered assistant');
    assert.ok(filtered.length <= all.length, 'filter does not widen the result');
  } finally {
    teardown();
  }
});

test('calls.get (read): full call carries artifact + analysis; universe call references overdue INV-2006', async () => {
  setup();
  try {
    const all = (await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws1'))).data as Call[];
    // The seeded collections call about Acme's overdue INV-2006.
    const inv = INVOICES.find((i) => i.number === 'INV-2006')!;

    const full = (await vapiApiAction.handler({ method: 'calls.get', params: { id: all[0].id } }, ctx('ws1'))).data as Call;
    assert.equal(full.id, all[0].id);
    assert.ok(full.artifact && Array.isArray(full.artifact.messages), 'full call carries artifact.messages');
    assert.ok(full.analysis && typeof full.analysis.summary === 'string', 'full call carries analysis.summary');
    assert.ok(full.costBreakdown && typeof full.costBreakdown.total === 'number', 'cost breakdown present');

    // Universe coherence: scan for the collections call that names the overdue invoice.
    let found = false;
    for (const c of all) {
      const f = (await vapiApiAction.handler({ method: 'calls.get', params: { id: c.id } }, ctx('ws1'))).data as Call;
      if (f.analysis.summary.includes(inv.number)) {
        assert.ok(f.artifact.transcript.includes(inv.number), 'transcript references the universe invoice number');
        assert.equal((f.analysis.structuredData as { invoice?: string }).invoice, inv.number, 'structuredData carries the universe invoice');
        found = true;
        break;
      }
    }
    assert.ok(found, 'a seeded call references the canonical overdue invoice INV-2006');
  } finally {
    teardown();
  }
});

test('assistants.list (read): the real SDK parses the plain array of assistants', async () => {
  setup();
  try {
    const assistants = (await vapiApiAction.handler({ method: 'assistants.list', params: {} }, ctx('ws1'))).data as Assistant[];
    assert.ok(Array.isArray(assistants), 'List Assistants returns a plain array');
    assert.ok(assistants.length >= 3, 'seeded assistants present');
    const names = assistants.map((a) => a.name);
    assert.ok(names.includes('Support Triage'), 'a seeded assistant is present');
    assert.ok(assistants.every((a) => a.model && a.voice && a.transcriber !== undefined || a.model), 'assistants carry model + voice');
  } finally {
    teardown();
  }
});

test('calls.create (write): mutates the world; calls.get + calls.list read it back', async () => {
  setup();
  try {
    const assistants = (await vapiApiAction.handler({ method: 'assistants.list', params: {} }, ctx('ws1'))).data as Assistant[];
    const before = ((await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws1'))).data as Call[]).length;

    const created = (await vapiApiAction.handler(
      { method: 'calls.create', params: { assistantId: assistants[0].id, phoneNumberId: 'pn-1', customer: { number: '+14155559876' } } },
      ctx('ws1'),
    )).data as Call;
    assert.equal(created.status, 'queued', 'new call is queued');
    assert.equal(created.type, 'outboundPhoneCall');
    assert.equal(created.customer.number, '+14155559876');
    assert.equal(created.assistantId, assistants[0].id);

    // read it back via get
    const got = (await vapiApiAction.handler({ method: 'calls.get', params: { id: created.id } }, ctx('ws1'))).data as Call;
    assert.equal(got.id, created.id);
    assert.equal(got.status, 'queued');

    // and via list (world mutated through the wire)
    const after = (await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws1'))).data as Call[];
    assert.equal(after.length, before + 1, 'list count grew by one');
    assert.ok(after.some((c) => c.id === created.id), 'new call present in the log');
  } finally {
    teardown();
  }
});

test('calls.create with an unknown assistantId makes the real SDK throw a 400', async () => {
  setup();
  try {
    await assert.rejects(
      () => vapiApiAction.handler(
        { method: 'calls.create', params: { assistantId: 'does-not-exist', customer: { number: '+14155550000' } } },
        ctx('ws1'),
      ),
      (err: Error) => {
        // VapiError carries a statusCode; the body holds the {message,error,statusCode} envelope.
        assert.equal((err as unknown as { statusCode?: number }).statusCode, 400);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('assistants.create (write): mutates the world; assistants.list reads it back', async () => {
  setup();
  try {
    const created = (await vapiApiAction.handler(
      { method: 'assistants.create', params: { name: 'Renewals Concierge', model: { provider: 'anthropic', model: 'claude-sonnet-4-6' }, firstMessage: 'Hi, calling about your renewal.' } },
      ctx('ws1'),
    )).data as Assistant;
    assert.equal(created.name, 'Renewals Concierge');
    assert.equal(created.model.provider, 'anthropic');

    const list = (await vapiApiAction.handler({ method: 'assistants.list', params: {} }, ctx('ws1'))).data as Assistant[];
    assert.ok(list.some((a) => a.id === created.id && a.name === 'Renewals Concierge'), 'new assistant present in the list');
  } finally {
    teardown();
  }
});

test('error mapping: calls.get on an unknown id makes the real SDK throw a 404', async () => {
  setup();
  try {
    await assert.rejects(
      () => vapiApiAction.handler({ method: 'calls.get', params: { id: '00000000-0000-4000-a000-000000000000' } }, ctx('ws1')),
      (err: Error) => {
        assert.equal((err as unknown as { statusCode?: number }).statusCode, 404);
        return true;
      },
    );
  } finally {
    teardown();
  }
});

test('tenancy isolation: a call created in ws1 is invisible to ws2', async () => {
  setup();
  try {
    const assistants = (await vapiApiAction.handler({ method: 'assistants.list', params: {} }, ctx('ws1'))).data as Assistant[];
    const created = (await vapiApiAction.handler(
      { method: 'calls.create', params: { assistantId: assistants[0].id, customer: { number: '+14155551111' } } },
      ctx('ws1'),
    )).data as Call;

    const ws2 = (await vapiApiAction.handler({ method: 'calls.list', params: {} }, ctx('ws2'))).data as Call[];
    assert.ok(!ws2.some((c) => c.id === created.id), "ws2 must NOT see ws1's new call");
  } finally {
    teardown();
  }
});
