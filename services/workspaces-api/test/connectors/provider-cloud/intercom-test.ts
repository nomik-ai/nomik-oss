// 🟣 PROVIDER-CLOUD — intercom simulator gate. The REAL intercom-client SDK builds
// the request + parses the response against the simulator; a wrong shape makes the
// SDK throw. Verifies the key read (contacts.search, conversations.list,
// conversations.find) AND writes (contacts.create, conversations.reply) end-to-end,
// universe-coherent, and that a write reads back.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  installInterceptor,
  uninstallInterceptor,
  registerSimulator,
} from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { intercomSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/intercom';
import { intercomApiAction } from '../../../src/modules/connectors/adapters/intercom/actions';
import type { ConnectorActionContext } from '../../../src/modules/connectors/types';

const ORIGIN = 'https://api.intercom.io';

function ctx(): ConnectorActionContext {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    credential: { access_token: mockToken('intercom_pat', 'ws1', 'intercom') },
  } as ConnectorActionContext;
}

async function call(method: string, params: Record<string, unknown>): Promise<unknown> {
  const res = await intercomApiAction.handler({ method, params }, ctx());
  return res.data;
}

function withHarness<T>(fn: () => Promise<T>): () => Promise<T> {
  return async () => {
    installInterceptor();
    registerSimulator(ORIGIN, intercomSimulator);
    try {
      return await fn();
    } finally {
      uninstallInterceptor();
      clearWorlds();
    }
  };
}

test('contacts.search → real SDK parses the universe-coherent list envelope', withHarness(async () => {
  // intercom-client conversations.search/contacts.search return a core.Page; .data = items.
  const page: any = await call('contacts.search', {
    query: { field: 'role', operator: '=', value: 'user' },
  });
  assert.ok(Array.isArray(page.data), 'Page.data is an array of contacts');
  assert.ok(page.data.length > 0, 'at least one user contact');
  for (const c of page.data) assert.equal(c.type, 'contact');
  // Universe coherence: an Acme contact (the shared CUSTOMERS universe) is present.
  const acme = page.data.find((c: any) => c.email === 'ap@acme.io');
  assert.ok(acme, 'Acme Robotics contact (ap@acme.io) present from the shared universe');
  assert.equal(acme.name, 'Robin Tran');
}));

test('conversations.list → real SDK parses the conversation.list Page', withHarness(async () => {
  const page: any = await call('conversations.list', {});
  assert.ok(Array.isArray(page.data), 'Page.data is the conversations array');
  assert.ok(page.data.length >= 6, 'six universe support threads');
  for (const conv of page.data) {
    assert.equal(conv.type, 'conversation');
    assert.ok(typeof conv.id === 'string');
    // list omits conversation_parts (matches real API).
    assert.equal(conv.conversation_parts, undefined);
  }
}));

test('conversations.find → full conversation incl. conversation_parts', withHarness(async () => {
  const page: any = await call('conversations.list', {});
  const id = page.data[0].id;
  const conv: any = await call('conversations.find', { conversation_id: id });
  assert.equal(conv.type, 'conversation');
  assert.equal(conv.id, id);
  assert.equal(conv.conversation_parts.type, 'conversation_part.list');
  assert.ok(conv.conversation_parts.conversation_parts.length > 0);
}));

test('contacts.find → 404 maps to an SDK error (unmodelled id)', withHarness(async () => {
  await assert.rejects(() => call('contacts.find', { contact_id: 'does_not_exist' }));
}));

test('contacts.create (write) → mutates world, reads back via search', withHarness(async () => {
  const created: any = await call('contacts.create', {
    role: 'user',
    email: 'new.buyer@nimbusdata.com',
    name: 'New Buyer',
  });
  assert.equal(created.type, 'contact');
  assert.equal(created.email, 'new.buyer@nimbusdata.com');
  assert.equal(created.role, 'user');
  assert.ok(/^[a-f0-9]{24}$/.test(created.id), '24-hex contact id');

  // Read back: the created contact is now findable by email.
  const page: any = await call('contacts.search', {
    query: { field: 'email', operator: '=', value: 'new.buyer@nimbusdata.com' },
  });
  assert.equal(page.data.length, 1, 'created contact is searchable');
  assert.equal(page.data[0].id, created.id);
}));

test('conversations.reply (write) → appends a part, reads back via find', withHarness(async () => {
  const page: any = await call('conversations.list', {});
  const id = page.data[0].id;
  const before: any = await call('conversations.find', { conversation_id: id });
  const beforeCount = before.conversation_parts.conversation_parts.length;

  const replied: any = await call('conversations.reply', {
    conversation_id: id,
    body: { message_type: 'comment', type: 'admin', admin_id: '8010101', body: '<p>On it — checking now.</p>' },
  });
  assert.equal(replied.type, 'conversation');
  assert.equal(replied.conversation_parts.conversation_parts.length, beforeCount + 1);

  const after: any = await call('conversations.find', { conversation_id: id });
  assert.equal(after.conversation_parts.conversation_parts.length, beforeCount + 1, 'reply persisted in world');
  const last = after.conversation_parts.conversation_parts.at(-1);
  assert.equal(last.body, '<p>On it — checking now.</p>');
  assert.equal(last.author.type, 'admin');
}));
