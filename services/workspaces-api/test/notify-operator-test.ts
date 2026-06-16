// OPERATOR-NOTIFY — locks the unified notify primitive's pure surface: the shared
// envelope builder (buildAgentNotice), its renderer (agent.notice → title/body), and
// the workflow `notify` step schema. The HTTP endpoint + workflow runner wiring are
// exercised by the live/dispatch suites; this pins the contract the two producers share.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentNotice } from '../src/modules/notifications/domain/agentNotice';
import { render } from '../src/modules/notifications/domain/render';
import { NotifyStepSchema } from '../src/modules/workflows/domain/types';

test('buildAgentNotice — agent.notice envelope reuses the locked mention class + persists', () => {
  const { event, eventRef, payload } = buildAgentNotice({
    workspaceId: 'ws-1',
    actorId: 'agent-7',
    message: 'Report ready',
    priority: 'high',
    deepLink: '/manage/connectors',
  });
  assert.equal(event.type, 'agent.notice');
  assert.equal(event.class, 'mention');        // reuses the LOCKED class set
  assert.equal(event.needs_judgment, true);    // → classifier persists it
  assert.equal(event.priority, 'high');        // high breaks through quiet hours
  assert.equal(event.actor.type, 'agent');
  assert.equal(event.actor.id, 'agent-7');
  assert.equal(event.workspaceId, 'ws-1');
  assert.match(eventRef, /^notice:/);          // unique per call → no false dedupe
  assert.equal(payload.eventId, eventRef);
  assert.equal(payload.message, 'Report ready');
  assert.equal(payload.deepLink, '/manage/connectors');
});

test('buildAgentNotice — defaults: normal priority, system actor for a workflow', () => {
  const { event } = buildAgentNotice({ workspaceId: 'ws-1', actorId: 'workflow', actorType: 'system', message: 'Done' });
  assert.equal(event.priority, 'normal');
  assert.equal(event.actor.type, 'system');
});

test('render — agent.notice: message is the title, deepLink rides in the JSON body', () => {
  const { event, payload } = buildAgentNotice({
    workspaceId: 'ws-1', actorId: 'a', message: 'Backup complete', deepLink: '/activity',
  });
  const r = render(event, payload);
  assert.equal(r.title, 'Backup complete');
  assert.equal(r.body, JSON.stringify({ deepLink: '/activity' }));
});

test('render — agent.notice: fromDisplayName prefixes the title; no deepLink → no body', () => {
  const { event, payload } = buildAgentNotice({
    workspaceId: 'ws-1', actorId: 'a', message: 'All green', fromDisplayName: 'Nomik',
  });
  const r = render(event, payload);
  assert.equal(r.title, 'Nomik: All green');
  assert.equal(r.body, undefined);
});

test('NotifyStepSchema — accepts a valid notify step, defaults priority to normal', () => {
  const parsed = NotifyStepSchema.parse({ id: 's1', kind: 'notify', message: 'heads up' });
  assert.equal(parsed.kind, 'notify');
  assert.equal(parsed.priority, 'normal');
});

test('NotifyStepSchema — rejects an empty message + an unknown priority', () => {
  assert.throws(() => NotifyStepSchema.parse({ id: 's1', kind: 'notify', message: '' }));
  assert.throws(() => NotifyStepSchema.parse({ id: 's1', kind: 'notify', message: 'x', priority: 'urgent' }));
});
