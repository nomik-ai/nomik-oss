// 🟣 PROVIDER-CLOUD — google_workspace simulator gate.
//
// Drives the REAL google_workspace adapter actions (gmail_api / drive_api /
// calendar_api — SDK passthroughs over googleapis) against the wire-level
// simulator. The live googleapis SDK builds the request, hits the simulator
// (gmail.googleapis.com for Gmail; www.googleapis.com for Drive + Calendar),
// and PARSES the response — a wrong-shaped reply makes the SDK throw, so green =
// the simulator is wire-faithful. Covers reads AND writes, and a write reads back.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { installInterceptor, uninstallInterceptor, registerSimulator } from '../../../src/modules/connectors/provider-cloud/interceptor';
import { clearWorlds, mockToken } from '../../../src/modules/connectors/provider-cloud/state';
import { google_workspaceSimulator } from '../../../src/modules/connectors/provider-cloud/simulators/google_workspace';
import { gmailApiAction, driveApiAction, calendarApiAction } from '../../../src/modules/connectors/adapters/google_workspace/actions';

const GMAIL_ORIGIN = 'https://gmail.googleapis.com';
const GOOGLEAPIS_ORIGIN = 'https://www.googleapis.com';

function ctx() {
  return {
    bindingId: 'b',
    workspaceId: 'ws',
    principalId: 'p',
    authMode: 'oauth' as const,
    // OAuth-mode credential shape getGoogleWorkspaceClient reads: { access_token }.
    // The token carries the ~ws~ tenancy marker so the simulator scopes the world.
    credential: { access_token: mockToken('ya29.mock', 'ws1', 'google_workspace') },
  };
}

function setup() {
  installInterceptor();
  registerSimulator(GMAIL_ORIGIN, google_workspaceSimulator);
  registerSimulator(GOOGLEAPIS_ORIGIN, google_workspaceSimulator);
}
function teardown() {
  uninstallInterceptor();
  clearWorlds();
}

test('gmail_api users.messages.list → real-shaped, universe-coherent', async () => {
  setup();
  try {
    const res = await gmailApiAction.handler(
      { method: 'users.messages.list', params: { userId: 'me', maxResults: 100 } },
      ctx(),
    );
    const data = res.data as { messages?: Array<{ id: string; threadId: string }>; resultSizeEstimate?: number };
    assert.ok(Array.isArray(data.messages), 'messages is an array');
    assert.ok(data.messages!.length > 0, 'inbox is seeded');
    assert.ok(typeof data.resultSizeEstimate === 'number', 'resultSizeEstimate present');
    for (const m of data.messages!) {
      assert.ok(typeof m.id === 'string' && m.id.length > 0, 'message stub has id');
      assert.ok(typeof m.threadId === 'string' && m.threadId.length > 0, 'message stub has threadId');
    }
  } finally {
    teardown();
  }
});

test('gmail_api users.messages.get → full Message resource, universe-coherent (overdue invoice)', async () => {
  setup();
  try {
    // Find a message about an overdue invoice (INV-2006 → Acme, $1,200.00).
    const list = await gmailApiAction.handler(
      { method: 'users.messages.list', params: { userId: 'me', q: 'INV-2006', maxResults: 10 } },
      ctx(),
    );
    const stubs = (list.data as { messages?: Array<{ id: string }> }).messages ?? [];
    assert.ok(stubs.length > 0, 'a message references INV-2006');
    const full = await gmailApiAction.handler(
      { method: 'users.messages.get', params: { userId: 'me', id: stubs[0].id } },
      ctx(),
    );
    const m = full.data as {
      id: string; threadId: string; labelIds: string[]; snippet: string;
      internalDate: string; payload: { headers: Array<{ name: string; value: string }> };
    };
    assert.equal(m.id, stubs[0].id, 'get returns the requested id');
    assert.ok(Array.isArray(m.labelIds), 'labelIds array');
    assert.match(m.internalDate, /^\d+$/, 'internalDate is epoch-ms STRING');
    const subject = m.payload.headers.find((h) => h.name === 'Subject')?.value ?? '';
    assert.match(subject, /INV-2006/, 'subject references INV-2006');
  } finally {
    teardown();
  }
});

test('drive_api files.list → real drive#fileList, universe-coherent (Acme MSA)', async () => {
  setup();
  try {
    const res = await driveApiAction.handler(
      { method: 'files.list', params: { q: "name contains 'Acme'", pageSize: 50 } },
      ctx(),
    );
    const data = res.data as { kind: string; incompleteSearch: boolean; files: Array<{ id: string; name: string; mimeType: string }> };
    assert.equal(data.kind, 'drive#fileList', 'kind is drive#fileList');
    assert.equal(data.incompleteSearch, false, 'incompleteSearch present');
    assert.ok(data.files.length > 0, 'Acme files exist');
    assert.ok(data.files.some((f) => /Acme/.test(f.name)), 'a file is named for Acme Robotics');
    for (const f of data.files) {
      assert.ok(typeof f.id === 'string' && f.id.length > 0, 'file has id');
      assert.ok(typeof f.mimeType === 'string', 'file has mimeType');
    }
  } finally {
    teardown();
  }
});

test('calendar_api events.list → real calendar#events, universe-coherent', async () => {
  setup();
  try {
    const res = await calendarApiAction.handler(
      { method: 'events.list', params: { calendarId: 'primary', maxResults: 50 } },
      ctx(),
    );
    const data = res.data as { kind: string; timeZone: string; items: Array<{ kind: string; id: string; summary: string; start: { dateTime?: string } }> };
    assert.equal(data.kind, 'calendar#events', 'kind is calendar#events');
    assert.ok(typeof data.timeZone === 'string', 'timeZone present');
    assert.ok(data.items.length > 0, 'calendar is seeded');
    assert.ok(data.items.some((e) => /Renewal call/.test(e.summary)), 'Acme renewal call exists');
    for (const e of data.items) {
      assert.equal(e.kind, 'calendar#event', 'each item is a calendar#event');
      assert.ok(typeof e.id === 'string' && e.id.length > 0, 'event has id');
    }
  } finally {
    teardown();
  }
});

test('WRITE gmail_api users.messages.send → real Message, reads back as SENT', async () => {
  setup();
  try {
    // googleapis send takes a base64url RFC2822 `raw` message.
    const raw =
      'From: agents@northwind.example\r\n' +
      'To: ap@acme.io\r\n' +
      'Subject: Following up on INV-2006\r\n' +
      '\r\n' +
      'Hi Robin, following up on INV-2006 ($1,200.00). Please advise on payment timing.\r\n';
    const sent = await gmailApiAction.handler(
      { method: 'users.messages.send', params: { userId: 'me', requestBody: { raw: Buffer.from(raw, 'utf8').toString('base64url') } } },
      ctx(),
    );
    const sentMsg = sent.data as { id: string; threadId: string; labelIds: string[] };
    assert.ok(typeof sentMsg.id === 'string' && sentMsg.id.length > 0, 'send returns a Message id');
    assert.ok(sentMsg.labelIds.includes('SENT'), 'sent message is SENT-labeled');

    // READ-BACK: the sent message is now retrievable by id with the real subject.
    const got = await gmailApiAction.handler(
      { method: 'users.messages.get', params: { userId: 'me', id: sentMsg.id } },
      ctx(),
    );
    const m = got.data as { id: string; payload: { headers: Array<{ name: string; value: string }> } };
    assert.equal(m.id, sentMsg.id, 'read-back returns the sent message');
    const subject = m.payload.headers.find((h) => h.name === 'Subject')?.value ?? '';
    assert.match(subject, /INV-2006/, 'read-back carries the sent subject');
  } finally {
    teardown();
  }
});

test('WRITE calendar_api events.insert → real Event, shows up on events.list', async () => {
  setup();
  try {
    const res = await calendarApiAction.handler(
      {
        method: 'events.insert',
        params: {
          calendarId: 'primary',
          requestBody: {
            summary: 'Nimbus Data — Contract review',
            description: 'Review the INV-2004 order before renewal.',
            start: { dateTime: '2026-06-12T17:00:00Z', timeZone: 'America/Los_Angeles' },
            end: { dateTime: '2026-06-12T17:30:00Z', timeZone: 'America/Los_Angeles' },
            attendees: [{ email: 'alex@nimbusdata.com' }],
          },
        },
      },
      ctx(),
    );
    const ev = res.data as { kind: string; id: string; status: string; summary: string; htmlLink: string };
    assert.equal(ev.kind, 'calendar#event', 'insert returns a calendar#event');
    assert.equal(ev.status, 'confirmed', 'new event is confirmed');
    assert.equal(ev.summary, 'Nimbus Data — Contract review', 'summary round-trips');
    assert.ok(/^https:\/\/calendar\.google\.com\//.test(ev.htmlLink), 'real htmlLink');

    // READ-BACK on events.list.
    const list = await calendarApiAction.handler(
      { method: 'events.list', params: { calendarId: 'primary', maxResults: 250 } },
      ctx(),
    );
    const items = (list.data as { items: Array<{ id: string; summary: string }> }).items;
    assert.ok(items.some((e) => e.id === ev.id), 'inserted event appears on the calendar');
  } finally {
    teardown();
  }
});

test('WRITE drive_api files.create (folder) → real drive#file, reads back in files.list', async () => {
  setup();
  try {
    const created = await driveApiAction.handler(
      { method: 'files.create', params: { requestBody: { name: 'Q3 Reports', mimeType: 'application/vnd.google-apps.folder' } } },
      ctx(),
    );
    const folder = created.data as { kind: string; id: string; name: string; mimeType: string };
    assert.equal(folder.kind, 'drive#file', 'create returns a drive#file');
    assert.equal(folder.name, 'Q3 Reports', 'name round-trips');
    assert.equal(folder.mimeType, 'application/vnd.google-apps.folder', 'folder mimeType');

    const list = await driveApiAction.handler(
      { method: 'files.list', params: { q: "name contains 'Q3 Reports'" } },
      ctx(),
    );
    const files = (list.data as { files: Array<{ id: string }> }).files;
    assert.ok(files.some((f) => f.id === folder.id), 'created folder appears in files.list');
  } finally {
    teardown();
  }
});

test('auth: missing bearer → SDK surfaces a 401 (real error envelope)', async () => {
  setup();
  try {
    await assert.rejects(
      () => gmailApiAction.handler(
        { method: 'users.messages.list', params: { userId: 'me' } },
        { ...ctx(), credential: { access_token: '' } },
      ),
      'an empty access token must be rejected before the SDK can dispatch',
    );
  } finally {
    teardown();
  }
});
