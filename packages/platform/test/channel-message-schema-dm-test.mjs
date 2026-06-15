// Regression: DM rows on the wire are the raw `AgentMessage` shape (id/from/to/threadId/content/
// timestamp — no `channelId`, no `fromAlias`, no `mentions`). When the read boundary was unified
// (services/runtime-api ChannelService.getChannelHistory) it started running every history row
// through `parseChannelMessage`. The schema required `channelId`/`fromAlias`/`mentions`, so EVERY
// DM row was dropped as "malformed channel row" — DM transcripts came back empty on every
// browser refresh. The fix makes those three fields OPTIONAL because every consumer re-derives
// them after parse: `channelId` from the URL arg, `fromAlias` from the live roster, `mentions`
// from `coerceMentions(undefined → [])`.
//
// This test locks the contract: a DM-shaped row MUST parse; a channel-shaped row MUST parse;
// a truly malformed row (no id / no content) MUST still fail.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChannelMessage } from '../dist/events/messaging.js';

test('parseChannelMessage: DM AgentMessage wire shape parses (regression)', () => {
  const dmRow = {
    id: 'a3f4',
    from: 'human-id',
    to: 'agent-id',
    threadId: 'agent-id.human-id',
    content: 'hello',
    timestamp: '2026-05-26T13:00:00Z',
  };
  const r = parseChannelMessage(dmRow);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
});

test('parseChannelMessage: full ChannelMessage wire shape parses', () => {
  const chRow = {
    id: 'b5e7',
    channelId: 'global',
    from: 'human-id',
    fromAlias: 'Gabriel',
    mentions: [],
    content: 'hey channel',
    timestamp: '2026-05-26T13:00:00Z',
  };
  const r = parseChannelMessage(chRow);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
});

test('parseChannelMessage: rejects rows missing core fields (id / from / content / timestamp)', () => {
  assert.equal(parseChannelMessage({}).success, false);
  assert.equal(parseChannelMessage({ id: 'x' }).success, false);
  assert.equal(parseChannelMessage({ id: 'x', from: 'y' }).success, false);
  assert.equal(parseChannelMessage({ id: 'x', from: 'y', content: 'z' }).success, false);
  assert.equal(
    parseChannelMessage({ id: 'x', from: 'y', content: 'z', timestamp: '2026-05-26T13:00:00Z' }).success,
    true,
  );
});

test('parseChannelMessage: a correction row (correctsId) parses AND preserves the back-pointer', () => {
  // MESSAGE-CORRECTION-SPEC — a correction is a normal chat row carrying `correctsId`. The schema
  // must both ACCEPT it and PRESERVE it through parse (the UI reads it to link the two messages).
  const correctionRow = {
    id: 'corr-1',
    channelId: 'global',
    from: 'human-id',
    mentions: [],
    content: 'Correction: it was invoice #205, not #204',
    timestamp: '2026-06-03T13:00:00Z',
    correctsId: 'orig-204',
  };
  const r = parseChannelMessage(correctionRow);
  assert.equal(r.success, true, r.success ? '' : JSON.stringify(r.error.issues));
  assert.equal(r.success && r.data.correctsId, 'orig-204', 'correctsId must survive parse (passthrough + typed)');
});

test('parseChannelMessage: system rows still require kind=system + event + actorId', () => {
  const systemRow = {
    kind: 'system',
    id: 'sys-1',
    channelId: 'global',
    timestamp: '2026-05-26T13:00:00Z',
    event: 'channel_created',
    actorId: 'human-id',
  };
  assert.equal(parseChannelMessage(systemRow).success, true);
  const badSystem = { kind: 'system', id: 'sys-2', channelId: 'g', timestamp: 't' }; // missing event + actorId
  assert.equal(parseChannelMessage(badSystem).success, false);
});
