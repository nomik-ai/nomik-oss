#!/usr/bin/env tsx
// CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING §2 / D-CPBH-5 — channel acting-principal gate.
//
// The dominant UX is a human @mentioning an agent in a CHANNEL — but pre-fix the server-
// trusted X-Waker-Assertion (which lets the agent use the HUMAN's personal connectors) was
// minted ONLY on the 1:1 DM path. So "@agent summarize my email" in a channel fell back to
// workspace scope (or fail-closed). The channel envelope `from` is the synthetic
// `channel.<id>`, so the human must be threaded via opts.senderId and minted PER RECIPIENT,
// gated by isHuman (an agent posting in a channel must NOT become a waker for the recipient).
//
// This unit-tests DeliveryService.deliverToInboxes directly (no NATS) with a capturing pool.
// It MUST FAIL on pre-fix code: deliverToInboxes had no minter dep and stamped no assertion.
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/connector-channel-acting-principal-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeliveryService } from '../src/infrastructure/messaging/DeliveryService';

const WS = 'ws-chan-cpb';

function buildHarness() {
  const published: Array<{ subject: string; body: any }> = [];
  const pool: any = {
    get: async () => ({
      sc: {
        encode: (s: string) => new TextEncoder().encode(s),
        decode: (b: Uint8Array) => new TextDecoder().decode(b),
      },
      jetstream: () => ({
        publish: async (subject: string, data: Uint8Array) => {
          published.push({ subject, body: JSON.parse(new TextDecoder().decode(data)) });
          return { seq: published.length, duplicate: false };
        },
      }),
    }),
  };
  const identity: any = {
    wsId: () => WS,
    aliasOf: (id: string) => id,
    isHuman: (id: string) => id.startsWith('hum-'),
    listAgents: async () => [],
  };
  const mintCalls: Array<{ acting: string; agent: string }> = [];
  const deps: any = {
    readTasks: async () => [],
    mintWakerAssertion: async (acting: string, agent: string) => {
      mintCalls.push({ acting, agent });
      return `signed(${acting}->${agent})`;
    },
  };
  const delivery = new DeliveryService(pool, identity, deps);
  return { delivery, published, mintCalls };
}

const channel: any = { id: 'C1', kind: 'group', title: 'ops', members: [{ kind: 'agent', id: 'agt-1' }] };

test('deliverToInboxes: HUMAN channel sender → envelope carries actingPrincipalId + minted wakerAssertion', async () => {
  const { delivery, published, mintCalls } = buildHarness();
  await delivery.deliverToInboxes(channel, ['agt-1'], 'summarize my email', { senderId: 'hum-alice', messageId: 'm1' });
  assert.equal(published.length, 1);
  const env = published[0]!.body;
  assert.equal(env.actingPrincipalId, 'hum-alice', 'the human sender is the acting principal (not channel.<id>)');
  assert.equal(env.wakerAssertion, 'signed(hum-alice->agt-1)', 'a per-recipient assertion was minted + stamped');
  assert.equal(env.from, 'channel.C1', 'envelope `from` is still the synthetic channel sender');
  assert.deepEqual(mintCalls, [{ acting: 'hum-alice', agent: 'agt-1' }]);
});

test('deliverToInboxes: AGENT channel sender → NO acting principal / NO assertion (an agent is not a waker)', async () => {
  const { delivery, published, mintCalls } = buildHarness();
  await delivery.deliverToInboxes(channel, ['agt-1'], 'fyi', { senderId: 'agt-bob', messageId: 'm2' });
  assert.equal(published.length, 1);
  const env = published[0]!.body;
  assert.equal('actingPrincipalId' in env, false, 'an agent sender must not become an acting principal');
  assert.equal('wakerAssertion' in env, false);
  assert.deepEqual(mintCalls, [], 'no mint for a non-human sender');
});

test('deliverToInboxes: human sender, multiple recipients → assertion minted PER recipient', async () => {
  const { delivery, published, mintCalls } = buildHarness();
  const ch = { ...channel, members: [{ kind: 'agent', id: 'agt-1' }, { kind: 'agent', id: 'agt-2' }] };
  await delivery.deliverToInboxes(ch, ['agt-1', 'agt-2'], 'team, check my calendar', { senderId: 'hum-alice', messageId: 'm3' });
  assert.equal(published.length, 2);
  for (const p of published) {
    assert.equal(p.body.actingPrincipalId, 'hum-alice');
    assert.match(p.body.wakerAssertion, /^signed\(hum-alice->agt-/);
  }
  assert.equal(mintCalls.length, 2, 'one mint per recipient (the assertion is bound to the specific agent)');
});

test('deliverToInboxes: no senderId (system delivery) → no acting principal', async () => {
  const { delivery, published, mintCalls } = buildHarness();
  await delivery.deliverToInboxes(channel, ['agt-1'], 'board notice', { messageId: 'm4' });
  const env = published[0]!.body;
  assert.equal('actingPrincipalId' in env, false);
  assert.equal('wakerAssertion' in env, false);
  assert.deepEqual(mintCalls, []);
});
