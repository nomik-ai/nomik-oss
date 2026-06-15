// NOTIFICATION-ENGINE — pure unit guard for the out-of-band delivery path.
//
// No DB / NATS: the DeliveryDispatcher's prepare() is exercised with fake prefs +
// grant repos so we can assert the per-class channel decision, the action-token
// mint for approval-class notifications, and the deep link — plus the renderer's
// new connector/hire titles. Run: pnpm test:notif-delivery (tsx --test).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { EventEnvelope } from '@nomik/platform/events';
import { DeliveryDispatcher } from '../src/modules/notifications/application/DeliveryDispatcher';
import type { NotificationRepository } from '../src/modules/notifications/domain/NotificationRepository';
import type { NotificationActionGrantRepository } from '../src/modules/notifications/infrastructure/NotificationActionGrantRepository';
import { NotificationLiveHub } from '../src/modules/notifications/application/NotificationLiveHub';
import { render } from '../src/modules/notifications/domain/render';

const NO_LOG = { warn: () => {}, debug: () => {} } as unknown as import('winston').Logger;

// A repo stub whose getPrefs returns a chosen per-class pref; everything else throws
// if touched (prepare only reads getPrefs).
function fakeRepo(perClass: Record<string, string>): NotificationRepository {
  return {
    getPrefs: async () => ({
      workspaceId: 'ws',
      userId: 'u',
      perClass,
      channels: ['inapp'],
      quietHours: null,
      digestCadence: 'off',
      updatedAt: new Date(0).toISOString(),
    }),
  } as unknown as NotificationRepository;
}

function fakeGrants(): { repo: NotificationActionGrantRepository; minted: unknown[] } {
  const minted: unknown[] = [];
  const repo = {
    mint: async (input: unknown) => {
      minted.push(input);
      return 'TKN_RAW';
    },
  } as unknown as NotificationActionGrantRepository;
  return { repo, minted };
}

const baseEvent = (over: Partial<EventEnvelope> = {}): EventEnvelope => ({
  type: 'gate.needs_approval',
  class: 'approval',
  workspaceId: '11111111-1111-1111-1111-111111111111',
  actor: { type: 'agent', id: 'agent-1' },
  needs_judgment: true,
  priority: 'normal',
  emittedAt: new Date(0).toISOString(),
  ...over,
});

test('approval (no per-class pref) → push channel + action token + approval deep link', async () => {
  const { repo: grants, minted } = fakeGrants();
  const d = new DeliveryDispatcher(fakeRepo({}), grants, async () => {}, NO_LOG);
  const out = await d.prepare(
    'ws',
    baseEvent(),
    { approvalId: 'appr-9', tool: 'send_email' },
    { title: 'Agent requested approval for send_email' },
    [{ userId: 'u', notificationId: 'n1' }],
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0]!.notification.channels, ['push']);
  assert.equal(out[0]!.notification.actionToken, 'TKN_RAW');
  assert.equal(out[0]!.notification.deepLink, '/?approval=appr-9');
  assert.deepEqual(
    out[0]!.notification.actions?.map((a) => a.action),
    ['approve', 'deny'],
  );
  assert.equal(minted.length, 1); // exactly one token minted
});

test("per-class 'inapp' suppresses out-of-band delivery (recipient skipped)", async () => {
  const { repo: grants } = fakeGrants();
  const d = new DeliveryDispatcher(fakeRepo({ approval: 'inapp' }), grants, async () => {}, NO_LOG);
  const out = await d.prepare(
    'ws',
    baseEvent(),
    { approvalId: 'appr-9' },
    { title: 'x' },
    [{ userId: 'u', notificationId: 'n1' }],
  );
  assert.equal(out.length, 0);
});

test("threshold class with per-class 'email' → email channel, NO action token", async () => {
  const { repo: grants, minted } = fakeGrants();
  const d = new DeliveryDispatcher(fakeRepo({ threshold: 'email' }), grants, async () => {}, NO_LOG);
  const out = await d.prepare(
    'ws',
    baseEvent({ type: 'cost.cap.hard', class: 'threshold', priority: 'high' }),
    { scope: 'workspace' },
    { title: 'Hard cap hit' },
    [{ userId: 'u', notificationId: 'n1' }],
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0]!.notification.channels, ['email']);
  assert.equal(out[0]!.notification.actionToken, undefined);
  assert.equal(minted.length, 0); // approval-only mints tokens
});

test('send() invokes the deliver fn once per prepared payload', async () => {
  const { repo: grants } = fakeGrants();
  const calls: string[] = [];
  const d = new DeliveryDispatcher(fakeRepo({}), grants, async (p) => { calls.push(p.userId); }, NO_LOG);
  const out = await d.prepare(
    'ws',
    baseEvent(),
    { approvalId: 'a' },
    { title: 't' },
    [{ userId: 'u1', notificationId: 'n1' }, { userId: 'u2', notificationId: 'n2' }],
  );
  await d.send(out);
  assert.deepEqual(calls.sort(), ['u1', 'u2']);
});

test('renderer covers the new connector + hire + mention notification types', () => {
  const conn = render(baseEvent({ type: 'connector.needs_auth' }), { connectorKind: 'gmail', agentDisplayName: 'Nomik' });
  assert.match(conn.title, /connect gmail/i);

  const revoked = render(baseEvent({ type: 'connector.revoked' }), { connectorKind: 'slack' });
  assert.match(revoked.title, /reconnect slack/i);

  const hire = render(baseEvent({ type: 'hire.blocked' }), { role: 'CFO' });
  assert.match(hire.title, /CFO is hired but waiting/i);

  const mention = render(baseEvent({ type: 'mention.received' }), { fromDisplayName: 'Ada', channelId: 'c-1' });
  assert.match(mention.title, /Ada mentioned you/i);
  assert.equal(JSON.parse(mention.body!).channelId, 'c-1'); // deep-link payload

  // mention WITH a channel title → "#Y" renders
  const mentionCh = render(baseEvent({ type: 'mention.received' }), { fromDisplayName: 'Ada', channel: 'goals', channelId: 'c-1' });
  assert.match(mentionCh.title, /Ada mentioned you in #goals/i);

  // gate.needs_approval stores approvalId in the body so reminder re-delivery recovers it
  const gate = render(baseEvent({ type: 'gate.needs_approval', class: 'approval' }), { approvalId: 'appr-9', tool: 'send_email' });
  assert.equal(JSON.parse(gate.body!).approvalId, 'appr-9');

  // connector.revoked passes the producer's real reason through (not a hardcode)
  const rev = render(baseEvent({ type: 'connector.revoked' }), { connectorKind: 'slack', reason: 'credential-refresh-failed' });
  assert.equal(JSON.parse(rev.body!).reason, 'credential-refresh-failed');
});

test('NotificationLiveHub fans pings to the right user only + unsubscribes cleanly', () => {
  const hub = new NotificationLiveHub();
  let a = 0;
  let b = 0;
  const unsubA = hub.subscribe('ws', 'user-a', () => { a++; });
  hub.subscribe('ws', 'user-b', () => { b++; });

  hub.notify('ws', ['user-a']);
  assert.equal(a, 1);
  assert.equal(b, 0); // a different user's connection is untouched

  hub.notify('ws', ['user-a', 'user-b']);
  assert.equal(a, 2);
  assert.equal(b, 1);

  hub.notify('other-ws', ['user-a']); // same user id, different workspace → no fan
  assert.equal(a, 2);

  unsubA();
  hub.notify('ws', ['user-a']);
  assert.equal(a, 2); // unsubscribed → no more pings
});

test('NotificationLiveHub delivers to every open connection of one user (two tabs)', () => {
  const hub = new NotificationLiveHub();
  let hits = 0;
  hub.subscribe('ws', 'u', () => { hits++; });
  hub.subscribe('ws', 'u', () => { hits++; });
  hub.notify('ws', ['u']);
  assert.equal(hits, 2);
});
