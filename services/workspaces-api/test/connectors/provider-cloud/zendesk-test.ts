// 🟣 PROVIDER-CLOUD — zendesk simulator gate. The REAL node-zendesk SDK builds the
// request (REST GET/POST/PUT against <subdomain>.zendesk.com/api/v2, Bearer OAuth)
// and parses the response against the simulator; a wrong shape or status makes the
// SDK throw. Verifies the key reads (tickets.list/show, search.query, users.list,
// organizations.list) AND writes (tickets.create, tickets.update) end-to-end,
// universe-coherent, and that a write reads back.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  installInterceptor,
  uninstallInterceptor,
  registerSimulator,
} from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { zendeskSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/zendesk';
import { zendeskApiAction } from '../../../src/modules/connectors/adapters/zendesk/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://northwind.zendesk.com';

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    // node-zendesk reads { access_token, subdomain }; the token carries the
    // workspace so the per-workspace world resolves on the wire.
    credential: {
      access_token: mockToken('zd_oauth', 'ws1', 'zendesk'),
      subdomain: 'northwind',
    },
  } as ConnectorActionContext;
}

// Single-object call (create with a body object).
async function callParams(method: string, params: Record<string, unknown>): Promise<any> {
  const res = await zendeskApiAction.handler({ method, params }, ctx());
  return res.data;
}
// Positional call (show/update/search take ordered args).
async function callArgs(method: string, args: unknown[]): Promise<any> {
  const res = await zendeskApiAction.handler({ method, args }, ctx());
  return res.data;
}

function withHarness<T>(fn: () => Promise<T>): () => Promise<T> {
  return async () => {
    installInterceptor();
    registerSimulator(ORIGIN, zendeskSimulator);
    try {
      return await fn();
    } finally {
      uninstallInterceptor();
      clearWorlds();
    }
  };
}

test('tickets.list → real SDK flattens the universe-coherent list envelope', withHarness(async () => {
  // node-zendesk tickets.list() (getAll) returns the flattened tickets array.
  const tickets: any[] = await callArgs('tickets.list', []);
  assert.ok(Array.isArray(tickets), 'tickets.list returns an array');
  assert.ok(tickets.length >= 30, '25 curated + 8 universe tickets');
  for (const t of tickets) {
    assert.equal(typeof t.id, 'number');
    assert.ok(typeof t.subject === 'string');
    // list omits the embedded comment thread (matches the real Ticket object).
    assert.equal(t.comments, undefined);
    assert.ok(t.via && typeof t.via.channel === 'string', 'via is the {channel, source} object');
  }
  // Universe coherence: an Acme overdue-invoice billing ticket names the INV number.
  const billing = tickets.find((t) => /Question about invoice INV-2006/.test(t.subject));
  assert.ok(billing, 'Acme overdue-invoice billing ticket (INV-2006) present from the shared universe');
  assert.deepEqual(billing.tags.includes('billing'), true);
}));

test('tickets.show → real SDK extracts the singular {ticket} wrapper', withHarness(async () => {
  const tickets: any[] = await callArgs('tickets.list', []);
  const id = tickets[0].id;
  // node-zendesk get-class methods return { response, result } where result is the
  // jsonAPINames-extracted ticket object.
  const { result: t }: any = await callArgs('tickets.show', [id]);
  assert.equal(t.id, id, 'jsonAPINames extracts the ticket object');
  assert.ok(typeof t.subject === 'string');
  assert.equal(typeof t.requester_id, 'number');
}));

test('search.query → real SDK parses the {results} envelope', withHarness(async () => {
  // search.query (get) returns { response, result }; result = the results array.
  const { result: results }: any = await callArgs('search.query', ['status:open type:ticket']);
  assert.ok(Array.isArray(results), 'search.query returns the results array');
  assert.ok(results.length > 0, 'open tickets matched');
  for (const r of results) {
    assert.equal(r.result_type, 'ticket');
    assert.equal(r.status, 'open');
  }
}));

test('users.list + organizations.list → universe people/orgs present', withHarness(async () => {
  const users: any[] = await callArgs('users.list', []);
  assert.ok(Array.isArray(users) && users.length > 0);
  for (const u of users) assert.ok(['end-user', 'agent', 'admin'].includes(u.role));
  // The universe customer contact for Acme is a Zendesk end-user.
  const robin = users.find((u) => u.email === 'ap@acme.io');
  assert.ok(robin, 'Acme universe contact (ap@acme.io) present');
  assert.equal(robin.name, 'Robin Tran');

  const orgs: any[] = await callArgs('organizations.list', []);
  assert.ok(Array.isArray(orgs) && orgs.length > 0);
  assert.ok(orgs.some((o) => o.name === 'Acme Robotics'), 'Acme Robotics org present');
}));

test('tickets.show(unknown id) → 404 maps to an SDK throw', withHarness(async () => {
  await assert.rejects(() => callArgs('tickets.show', [99999999]));
}));

test('tickets.create (write) → mutates world, reads back via show', withHarness(async () => {
  // create (post) returns { response, result } where result is the created ticket.
  const { result: created }: any = await callParams('tickets.create', {
    ticket: {
      subject: 'New onboarding question from Nimbus',
      comment: { body: 'How do we add two more seats?', public: true },
      requester_id: 803, // a universe end-user
      priority: 'normal',
      type: 'question',
      tags: ['onboarding'],
    },
  });
  assert.equal(created.subject, 'New onboarding question from Nimbus');
  assert.equal(created.status, 'new');
  assert.equal(typeof created.id, 'number');
  assert.equal(created.comments, undefined, 'create returns the summary (no inline comments)');

  // Read back: the created ticket is now fetchable by id and in the list.
  const { result: readBack }: any = await callArgs('tickets.show', [created.id]);
  assert.equal(readBack.id, created.id);
  assert.equal(readBack.subject, 'New onboarding question from Nimbus');

  const tickets: any[] = await callArgs('tickets.list', []);
  assert.ok(tickets.some((t) => t.id === created.id), 'created ticket appears in the list');
}));

test('tickets.update (write) → solves a ticket, reads back the new status', withHarness(async () => {
  const tickets: any[] = await callArgs('tickets.list', []);
  const open = tickets.find((t) => t.status === 'open');
  assert.ok(open, 'an open ticket exists to solve');

  // update (put) returns { response, result } where result is the updated ticket.
  const { result: updated }: any = await callArgs('tickets.update', [
    open.id,
    { ticket: { status: 'solved', comment: { body: 'Resolved — closing this out.', public: true } } },
  ]);
  assert.equal(updated.id, open.id);
  assert.equal(updated.status, 'solved');

  const { result: readBack }: any = await callArgs('tickets.show', [open.id]);
  assert.equal(readBack.status, 'solved', 'status mutation persisted in the world');
}));
