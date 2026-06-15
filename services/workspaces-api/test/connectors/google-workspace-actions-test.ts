#!/usr/bin/env tsx
// WS-CONNECTORS-SDK — Google Workspace passthrough action tests.
//
// Three generic passthrough actions (gmail_api / drive_api / calendar_api)
// dispatch any googleapis method path. Mocking happens via
// __setGoogleWorkspaceClientFactory so tests never hit any Google API.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  __setGoogleWorkspaceClientFactory,
  type GoogleWorkspaceClient,
} from '../../src/modules/connectors/adapters/google_workspace/client';
import {
  googleWorkspaceActions,
  gmailApiAction,
  driveApiAction,
  calendarApiAction,
} from '../../src/modules/connectors/adapters/google_workspace/actions';
import type { ConnectorActionContext } from '../../src/modules/connectors/types';

const ctxOauth = (token = 'ya29.fake'): ConnectorActionContext => ({
  bindingId: 'b', workspaceId: '00000000-0000-4000-8000-000000000001',
  principalId: '00000000-0000-4000-8000-000000000002',
  credential: { access_token: token },
});

interface MockCall { path: string; arg: unknown }
// Build a googleapis-shaped client: each leaf method records its single arg and
// returns a GaxiosResponse-like { data } envelope so we can assert unwrap.
function makeMock(returns: Record<string, unknown> = {}) {
  const calls: MockCall[] = [];
  const leaf = (path: string) => async (arg: unknown) => {
    calls.push({ path, arg });
    return { data: returns[path] ?? { ok: true }, status: 200 };
  };
  const client: GoogleWorkspaceClient = {
    gmail: {
      users: {
        getProfile: leaf('users.getProfile'),
        messages: { list: leaf('users.messages.list'), send: leaf('users.messages.send'), get: leaf('users.messages.get') },
        drafts: { create: leaf('users.drafts.create') },
        labels: { list: leaf('users.labels.list') },
      },
    } as any,
    drive: {
      files: { list: leaf('files.list'), create: leaf('files.create'), get: leaf('files.get') },
      permissions: { create: leaf('permissions.create') },
    } as any,
    calendar: {
      events: { list: leaf('events.list'), insert: leaf('events.insert'), quickAdd: leaf('events.quickAdd') },
      freebusy: { query: leaf('freebusy.query') },
    } as any,
  };
  return { client, calls };
}
function install(c: GoogleWorkspaceClient) {
  __setGoogleWorkspaceClientFactory(() => c);
  return () => __setGoogleWorkspaceClientFactory(null);
}

// ── frozen-array contract ──────────────────────────────────────────────────

test('googleWorkspaceActions: 6 passthrough actions in declared order', () => {
  assert.equal(googleWorkspaceActions.length, 6);
  assert.deepEqual(
    googleWorkspaceActions.map((a) => a.name),
    ['gmail_api', 'drive_api', 'calendar_api', 'drive_download_file', 'gmail_download_attachment', 'draft_email'],
  );
});

// ── auth-missing rejection ─────────────────────────────────────────────────

test('google_workspace: missing access_token → throws', async () => {
  await assert.rejects(
    () => gmailApiAction.handler(
      { method: 'users.labels.list', params: { userId: 'me' } },
      { ...ctxOauth(), credential: {} } as ConnectorActionContext,
    ),
    /missing access_token/,
  );
});

// ── Gmail passthrough ────────────────────────────────────────────────────────

test('gmail_api: dispatches the named method with params + unwraps .data', async () => {
  const { client, calls } = makeMock({ 'users.messages.list': { messages: [{ id: 'm1' }], resultSizeEstimate: 1 } });
  const restore = install(client);
  try {
    const out = await gmailApiAction.handler(
      { method: 'users.messages.list', params: { userId: 'me', q: 'is:unread', maxResults: 20 } },
      ctxOauth(),
    );
    assert.equal(calls[0].path, 'users.messages.list');
    assert.deepEqual(calls[0].arg, { userId: 'me', q: 'is:unread', maxResults: 20 });
    assert.deepEqual((out.data as any).messages, [{ id: 'm1' }]);
  } finally { restore(); }
});

test('gmail_api: send with requestBody is passed verbatim', async () => {
  const { client, calls } = makeMock();
  const restore = install(client);
  try {
    await gmailApiAction.handler(
      { method: 'users.messages.send', params: { userId: 'me', requestBody: { raw: 'BASE64URL' } } },
      ctxOauth(),
    );
    assert.equal(calls[0].path, 'users.messages.send');
    assert.deepEqual((calls[0].arg as any).requestBody, { raw: 'BASE64URL' });
  } finally { restore(); }
});

test('gmail_api: deep path (users.drafts.create) resolves', async () => {
  const { client, calls } = makeMock({ 'users.drafts.create': { id: 'd1' } });
  const restore = install(client);
  try {
    const out = await gmailApiAction.handler(
      { method: 'users.drafts.create', params: { userId: 'me', requestBody: { message: { raw: 'X' } } } },
      ctxOauth(),
    );
    assert.equal(calls[0].path, 'users.drafts.create');
    assert.equal((out.data as any).id, 'd1');
  } finally { restore(); }
});

test('gmail_api: users.* method dispatches with the provided params (userId required)', async () => {
  const { client, calls } = makeMock();
  const restore = install(client);
  try {
    // users.* methods require params.userId (validator added 71f32264); the SDK passthrough
    // forwards the params object verbatim to the resolved method.
    await gmailApiAction.handler({ method: 'users.getProfile', params: { userId: 'me' } }, ctxOauth());
    assert.deepEqual(calls[0].arg, { userId: 'me' });
  } finally { restore(); }
});

// ── Drive passthrough ─────────────────────────────────────────────────────────

test('drive_api: files.create dispatches with requestBody', async () => {
  const { client, calls } = makeMock({ 'files.create': { id: 'f_new' } });
  const restore = install(client);
  try {
    const out = await driveApiAction.handler(
      { method: 'files.create', params: { requestBody: { name: 'Reports', mimeType: 'application/vnd.google-apps.folder' } } },
      ctxOauth(),
    );
    assert.equal(calls[0].path, 'files.create');
    assert.equal((out.data as any).id, 'f_new');
  } finally { restore(); }
});

// ── Calendar passthrough ───────────────────────────────────────────────────────

test('calendar_api: events.quickAdd dispatches', async () => {
  const { client, calls } = makeMock({ 'events.quickAdd': { id: 'e1', summary: 'Lunch with Sam' } });
  const restore = install(client);
  try {
    const out = await calendarApiAction.handler(
      { method: 'events.quickAdd', params: { calendarId: 'primary', text: 'Lunch with Sam tomorrow 1pm' } },
      ctxOauth(),
    );
    assert.equal(calls[0].path, 'events.quickAdd');
    assert.equal((out.data as any).summary, 'Lunch with Sam');
  } finally { restore(); }
});

// ── surface isolation + error paths ────────────────────────────────────────────

test('gmail_api: a Drive method on the Gmail client fails (surface isolation)', async () => {
  const { client } = makeMock();
  const restore = install(client);
  try {
    await assert.rejects(
      () => gmailApiAction.handler({ method: 'files.list' }, ctxOauth()),
      /unknown method path/,
    );
  } finally { restore(); }
});

test('gmail_api: unknown method path → throws with the failing segment', async () => {
  const { client } = makeMock();
  const restore = install(client);
  try {
    await assert.rejects(
      // userId provided so the users.* validator passes and path resolution reaches the bad segment.
      () => gmailApiAction.handler({ method: 'users.bogus.list', params: { userId: 'me' } }, ctxOauth()),
      /no 'bogus'/,
    );
  } finally { restore(); }
});

test('gmail_api: prototype-walk segment is refused', async () => {
  const { client } = makeMock();
  const restore = install(client);
  try {
    await assert.rejects(
      () => gmailApiAction.handler({ method: '__proto__.polluted' }, ctxOauth()),
      /illegal path segment/,
    );
  } finally { restore(); }
});
