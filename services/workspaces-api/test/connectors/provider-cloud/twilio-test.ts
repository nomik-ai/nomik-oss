// 🟣 PROVIDER-CLOUD — Twilio simulator gate. Drives the REAL twilio v6 SDK (via the
// connector's `api` passthrough action) against the simulator: the SDK builds the
// HTTP request, hits the interceptor, and PARSES the reply. A wrong-shaped reply
// makes the SDK's Page/Instance deserializers throw — that is the correctness gate.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { twilioSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/twilio';
import { twilioApiAction } from '../../../src/modules/connectors/adapters/twilio/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.twilio.com';
const ACCOUNT_SID = 'AC' + '0a1b2c3d4e5f60718293a4b5c6d7e8f9';

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    // Real Twilio credential shape: { accountSid, authToken }. The workspace marker
    // lives in the authToken so the Basic-auth header carries tenancy on the wire.
    credential: {
      accountSid: ACCOUNT_SID,
      authToken: mockToken('tok', 'ws1', 'twilio'),
    },
  } as ConnectorActionContext;
}

function setup() {
  installInterceptor();
  registerSimulator(ORIGIN, twilioSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('twilio: messages.list returns the universe-coherent SMS log (real SDK parses the list envelope)', async () => {
  setup();
  try {
    const res = await twilioApiAction.handler({ method: 'messages.list', params: { limit: 100 } }, ctx());
    const data = res.data as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(data), 'list returns an array of MessageInstance');
    assert.ok(data.length >= 30, `expected a rich log, got ${data.length}`);

    // SDK deserialized snake_case → camelCase on the instances.
    const first = data[0];
    assert.equal(typeof first.sid, 'string');
    assert.ok((first.sid as string).startsWith('SM'), 'sid is an SM… message SID');
    assert.equal(first.accountSid, ACCOUNT_SID, 'accountSid round-trips');
    assert.ok('numSegments' in first && 'priceUnit' in first, 'full Message resource fields present');

    // Universe coherence: an overdue INV-2006 reminder to our customer Acme, sent
    // FROM the Northwind brand (the inbound reply also references INV-2006).
    const inv = data.find((m) => typeof m.body === 'string' && (m.body as string).includes('INV-2006') && (m.body as string).includes('Northwind'));
    assert.ok(inv, 'a Northwind-branded SMS references the overdue INV-2006');
    assert.equal(inv!.direction, 'outbound-api', 'the branded reminder is outbound');
  } finally {
    teardown();
  }
});

test('twilio: messages.list To-filter narrows the log (real SDK parses each filtered page)', async () => {
  setup();
  try {
    const all = (await twilioApiAction.handler({ method: 'messages.list', params: { limit: 200 } }, ctx())).data as Array<Record<string, unknown>>;
    // Pick a recipient that exists in the seeded log.
    const sample = all.find((m) => typeof m.to === 'string' && (m.to as string).startsWith('+'));
    assert.ok(sample, 'log has a recipient to filter on');
    const to = sample!.to as string;

    const filtered = (await twilioApiAction.handler({ method: 'messages.list', params: { to, limit: 200 } }, ctx())).data as Array<Record<string, unknown>>;
    assert.ok(filtered.length > 0, 'To-filter returns the matching messages');
    assert.ok(filtered.every((m) => m.to === to), 'every result matches the To filter');

    // A recipient that is not in the log → an empty (but well-formed) list envelope.
    const none = (await twilioApiAction.handler({ method: 'messages.list', params: { to: '+19998887777', limit: 5 } }, ctx())).data as Array<unknown>;
    assert.ok(Array.isArray(none) && none.length === 0, 'unknown recipient yields an empty list, not an error');
  } finally {
    teardown();
  }
});

test('twilio: messages.create queues a message and a follow-up list reads it back (write mutates world)', async () => {
  setup();
  try {
    const before = (await twilioApiAction.handler({ method: 'messages.list', params: { limit: 200 } }, ctx())).data as Array<unknown>;
    const beforeCount = before.length;

    const created = (await twilioApiAction.handler({
      method: 'messages.create',
      params: { to: '+14155550999', from: '+15557122661', body: 'Northwind: your invoice INV-2009 is due soon.' },
    }, ctx())).data as Record<string, unknown>;

    assert.equal(typeof created.sid, 'string');
    assert.ok((created.sid as string).startsWith('SM'), 'created sid is SM…');
    assert.equal(created.status, 'queued', 'a freshly created message is queued');
    assert.equal(created.to, '+14155550999');
    assert.equal(created.from, '+15557122661');
    assert.equal(created.accountSid, ACCOUNT_SID);

    const after = (await twilioApiAction.handler({ method: 'messages.list', params: { limit: 200 } }, ctx())).data as Array<Record<string, unknown>>;
    assert.equal(after.length, beforeCount + 1, 'the queued message lands in the log');
    assert.ok(after.some((m) => m.sid === created.sid), 'the new sid reads back from list');
  } finally {
    teardown();
  }
});

test('twilio: messages.create without From or MessagingServiceSid → Twilio 21603 error', async () => {
  setup();
  try {
    await assert.rejects(
      () => twilioApiAction.handler({ method: 'messages.create', params: { to: '+14155550999', body: 'hi' } }, ctx()),
      (err: unknown) => {
        const e = err as { code?: number; status?: number; message?: string };
        assert.equal(e.code, 21603, 'real Twilio error code surfaced');
        assert.equal(e.status, 400);
        return true;
      },
    );
  } finally {
    teardown();
  }
});
