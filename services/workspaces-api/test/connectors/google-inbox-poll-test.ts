#!/usr/bin/env tsx
// WS-CONNECTORS — GoogleInboxPoller Gmail/Calendar diff + envelope shape.
//
// Exercises the pure poll logic (pollGmail / pollCalendar) with mock googleapis
// clients + a fake bus that captures publishes. Asserts the published envelope
// matches the webhook receiver's shape so the AutomationRunner accepts it.
// db + pool are unused by these methods (stubbed).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSONCodec } from 'nats';
import { GoogleInboxPoller } from '../../src/modules/connectors/adapters/google_workspace/GoogleInboxPoller';

const codec = JSONCodec();
const WS = '00000000-0000-4000-8000-000000000001';
const logger = { warn() {}, debug() {}, info() {}, error() {} } as any;

function fakeBus() {
  const published: Array<{ subject: string; envelope: any }> = [];
  return {
    published,
    nc: { publish: (subject: string, data: Uint8Array) => { published.push({ subject, envelope: codec.decode(data) }); } },
  };
}

const poller = () => new GoogleInboxPoller({} as any, logger, {} as any);

test('gmail baseline records historyId and publishes nothing', async () => {
  const bus = fakeBus();
  const gmail = { users: { getProfile: async () => ({ data: { historyId: '100', emailAddress: 'me@x.com' } }) } };
  const next = await (poller() as any).pollGmail(gmail, null, bus, WS, 'b1');
  assert.equal(next, '100');
  assert.equal(bus.published.length, 0);
});

test('gmail incremental publishes a mention for inbound mail and skips SENT', async () => {
  const bus = fakeBus();
  const gmail = {
    users: {
      history: {
        list: async () => ({
          data: {
            historyId: '205',
            history: [
              { messagesAdded: [{ message: { id: 'm1', threadId: 't1', labelIds: ['INBOX', 'UNREAD'] } }] },
              { messagesAdded: [{ message: { id: 'm2', threadId: 't2', labelIds: ['SENT'] } }] },
            ],
          },
        }),
      },
      messages: {
        get: async () => ({
          data: { threadId: 't1', snippet: 'hi there', payload: { headers: [
            { name: 'From', value: 'alice@x.com' }, { name: 'Subject', value: 'Hello' },
          ] } },
        }),
      },
      getProfile: async () => ({ data: { historyId: '205' } }),
    },
  };
  const next = await (poller() as any).pollGmail(gmail, '200', bus, WS, 'b1');
  assert.equal(next, '205');
  assert.equal(bus.published.length, 1, 'SENT message skipped, only inbound published');
  const p = bus.published[0];
  assert.equal(p.subject, `t.${WS}.events.mention.google_workspace`);
  assert.equal(p.envelope.class, 'mention');
  assert.equal(p.envelope.type, 'google_workspace.gmail_history_advance');
  assert.equal(p.envelope.actor.id, 'poll:google_workspace:b1');
  assert.equal(p.envelope.payload.messageId, 'm1');
  assert.equal(p.envelope.payload.from, 'alice@x.com');
  assert.equal(p.envelope.payload.subject, 'Hello');
});

test('gmail re-baselines on 404 (historyId too old)', async () => {
  const bus = fakeBus();
  const gmail = {
    users: {
      history: { list: async () => { const e: any = new Error('not found'); e.code = 404; throw e; } },
      getProfile: async () => ({ data: { historyId: '999' } }),
    },
  };
  const next = await (poller() as any).pollGmail(gmail, '1', bus, WS, 'b1');
  assert.equal(next, '999');
  assert.equal(bus.published.length, 0);
});

test('calendar baseline sets a cursor and publishes nothing', async () => {
  const bus = fakeBus();
  const cal = { events: { list: async () => ({ data: { items: [] } }) } };
  const next = await (poller() as any).pollCalendar(cal, null, bus, WS, 'b1');
  assert.equal(typeof next, 'string');
  assert.equal(bus.published.length, 0);
});

test('calendar incremental publishes a routine event', async () => {
  const bus = fakeBus();
  const cal = {
    events: {
      list: async () => ({ data: { items: [
        { id: 'e1', summary: 'Sync', start: {}, end: {}, status: 'confirmed', htmlLink: 'h', updated: '2026-05-26T00:00:00Z' },
      ] } }),
    },
  };
  const next = await (poller() as any).pollCalendar(cal, '2026-05-25T00:00:00Z', bus, WS, 'b1');
  assert.equal(typeof next, 'string');
  assert.equal(bus.published.length, 1);
  assert.equal(bus.published[0].subject, `t.${WS}.events.routine.google_workspace`);
  assert.equal(bus.published[0].envelope.class, 'routine');
  assert.equal(bus.published[0].envelope.type, 'google_workspace.calendar_change');
  assert.equal(bus.published[0].envelope.payload.eventId, 'e1');
});
