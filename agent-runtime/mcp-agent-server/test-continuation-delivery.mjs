#!/usr/bin/env node
// 🟣 MOCK-CONNECT-PARITY §9 — the connector-resume DELIVERY-CONTRACT gate.
//
// WHY THIS EXISTS: the connector continuation resume was DEAD in production for
// months — the user clicked Connect and the agent stayed dormant. The pre-existing
// test-continuation-flow.mjs went
// green the whole time because it could only assert the WIDGET SHAPE (it
// re-implemented the widget builder and stubbed the deliver path: "We can't
// import the bundled index.ts here — it boots when imported"). The part that
// was broken — the message actually reaching the agent's inbox — was never
// under test.
//
// It IS testable now: the tsup-migration `invokedAsEntry` guard means importing
// AgentMCPServer from a test file does NOT auto-start the server. So this gate
// instantiates the REAL class, stubs only the NATS publish seam, drives the
// REAL fireContinuationActivated / fireContinuationRevoked, and asserts the
// three delivery invariants whose violation caused the dead resume:
//
//   (a) SELF-SKIP — the resume wake must NOT be authored by the agent's own id
//       (the worker drops self-authored inbox messages before the wake check).
//   (b) CHANNEL-INERT — a channel post can't wake an agent (only @mentions fan
//       out), so there MUST be a DIRECT inbox publish to t.<ws>.agents.inbox.<agentId>.
//   (c) WAKE — that direct message must carry wakeAuthorized:true.
//
// Run: node --import=tsx --test test-continuation-delivery.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StringCodec } from 'nats';

// PRINCIPAL.workspaceId + this.agentId are read from env at module load, so set
// them BEFORE the dynamic import of the (boot-guarded) server module.
const WS = 'ws-continuation-test';
const AGENT = 'agent-under-test-1234';
process.env.WORKSPACE_ID = WS;
process.env.AGENT_ID = AGENT;
process.env.OPERATOR_USER_ID = 'operator-9999';
process.env.OPERATOR_NAME = 'Op';
// The constructor reads these at module load (they gate _assertRequiredEnv); the
// values are irrelevant — we stub the NATS + HTTP seams the methods under test use.
process.env.WORKSPACES_API_URL = 'http://localhost:0';
process.env.AGENT_API_TOKEN = 'test-token';
process.env.NATS_CREDS = 'test-creds';

const sc = StringCodec();

/** Build a server with the NATS publish seam captured. Both delivery paths
 *  (deliverToInbox→publishInbox and notify) terminate in this.js.publish; we
 *  record every (subject, decoded message) and no-op ensureStream. */
async function makeServer() {
  // index.ts ends with `module.exports = { AgentMCPServer }`, which under tsx
  // shadows the ESM `export {}` — the class lands on the default export.
  const mod = await import('./src/index.ts');
  const AgentMCPServer = mod.AgentMCPServer ?? mod.default?.AgentMCPServer ?? mod.default;
  const server = new AgentMCPServer();
  const published = [];
  server.js = { publish: (subject, data) => { published.push({ subject, msg: JSON.parse(sc.decode(data)) }); } };
  // notify() guards on `this.nc` (the NATS connection) before publishing — stub
  // it truthy so the direct-wake path runs against our captured js.
  server.nc = {};
  server.ensureStream = async () => {};
  // connectorCatalog has a fallback (kind → displayName), but seed it so the
  // human-facing displayName is exercised too.
  server.connectorCatalog = new Map([['hubspot', { displayName: 'HubSpot', defaultMode: 'oauth' }]]);
  return { server, published };
}

const ENTRY = { reason: 'list my 3 newest CRM contacts', askerChannelId: 'channel.global', askerThread: undefined };
const inboxSubject = (to) => `t.${WS}.agents.inbox.${to}`;

/** In-memory stand-in for the AGENT_WIDGETS KV so the W-5 in-place flip path is exercised
 *  without a live NATS. Mirrors the nats KV surface the gateway touches: get → entry-or-null,
 *  put → store, entry shape {value:Uint8Array, operation, revision}. */
function fakeWidgetsKv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, sc.encode(JSON.stringify(v))]));
  let rev = 1;
  return {
    store,
    async get(key) {
      if (!store.has(key)) return null;
      return { key, value: store.get(key), operation: 'PUT', revision: rev };
    },
    async put(key, data) { store.set(key, data); return ++rev; },
    decode(key) { return store.has(key) ? JSON.parse(sc.decode(store.get(key))) : null; },
  };
}

test('activation resume DIRECTLY wakes the agent (defect b) from a non-self sender (defect a) with wakeAuthorized (defect c)', async () => {
  const { server, published } = await makeServer();
  await server.fireContinuationActivated('hubspot', ENTRY);

  // (b) CHANNEL-INERT → there must be a direct inbox publish to THIS agent.
  const directWakes = published.filter((p) => p.subject === inboxSubject(AGENT));
  assert.equal(directWakes.length, 1, `exactly one direct inbox wake to ${inboxSubject(AGENT)} (got ${directWakes.length}); without it the agent never resumes — this is the dead-resume bug`);
  const wake = directWakes[0].msg;

  // (a) SELF-SKIP → the wake must NOT be authored by the agent itself.
  assert.notEqual(wake.from, AGENT, 'resume wake must NOT be self-authored — the worker drops from===self BEFORE the wake check (inbox_skip reason:self)');
  assert.equal(wake.from, 'system.connector', 'resume wake rides the synthetic system.connector sender');

  // (c) WAKE → standby gate only rouses on wakeAuthorized / operator / authorized-DM.
  assert.equal(wake.wakeAuthorized, true, 'resume wake must carry wakeAuthorized:true or a self-rested agent stays dormant');

  // The wake content names the activated connector so the resumed turn has context.
  assert.match(wake.content, /\[connector_activated\] HubSpot is now active/);
  assert.match(wake.content, /list my 3 newest CRM contacts/);
});

test('activation posts NO card to the channel — connect-card state is FE-derived (no leaked resume prose)', async () => {
  // The agent no longer flips or posts a card.connect: workspace-web derives 'connected' from the
  // workspace bindings (source of truth). So activation lands ONLY the direct inbox wake — nothing on
  // the channel — and the internal `[connector_activated]` marker is never channel-visible.
  const { server, published } = await makeServer();
  await server.fireContinuationActivated('hubspot', ENTRY);

  const channelPosts = published.filter((p) => p.subject === inboxSubject('channel.global'));
  assert.equal(channelPosts.length, 0, 'activation must NOT post a card to the channel — the card is FE-derived now');
  // The resume wake is INBOX-ONLY (to the agent), and it legitimately carries the `[connector_activated]`
  // plumbing — that text just must never reach a CHANNEL, which is guaranteed above (no channel post).
  const wake = published.find((p) => p.subject === inboxSubject(AGENT))?.msg;
  assert.ok(wake, 'the direct resume wake still fires');
  assert.match(wake.content, /\[connector_activated\] HubSpot is now active/, 'the inbox wake carries the resume context');
});

test('activation does NOT mutate AGENT_WIDGETS — the agent never touches the card doc (FE owns it)', async () => {
  // Even with a seeded living card present, fireContinuationActivated must not write to the widgets
  // KV: the retired in-place flip is gone. The seed stays v1/idle; the FE flips the card from bindings.
  const { server, published } = await makeServer();
  const widgetId = `connect.${AGENT}.hubspot`;
  const kvKey = `${WS}.${widgetId}`;
  const seedDoc = { schema: 'nomik.widget.v1', id: widgetId, live: true, source: { connector: 'hubspot' },
    blocks: [{ type: 'card.connect', connector: 'hubspot', displayName: 'HubSpot', reason: 'old', state: 'idle',
      cta: { action_id: 'start_connect', label: 'Connect HubSpot', mode: 'oauth' }, alt_cta: { action_id: 'dismiss', label: 'Not now' } }] };
  const kv = fakeWidgetsKv({ [kvKey]: { widgetId, workspaceId: WS, channelId: 'channel.global', doc: seedDoc, version: 1 } });
  server.widgetsKv = async () => kv;

  await server.fireContinuationActivated('hubspot', { ...ENTRY, widgetId, createdAt: 111 });

  const stored = kv.decode(kvKey);
  assert.equal(stored.version, 1, 'activation must NOT bump the widget version — the agent does not flip the card');
  assert.equal(stored.doc.blocks[0].state, 'idle', 'the card.connect block is left untouched (state derived FE-side)');
  // No second channel message either, and the agent is still woken.
  const channelPosts = published.filter((p) => p.subject === inboxSubject('channel.global'));
  assert.equal(channelPosts.length, 0, 'no channel post — the flip is FE-side');
  const directWakes = published.filter((p) => p.subject === inboxSubject(AGENT));
  assert.equal(directWakes.length, 1, 'the agent is still woken to resume — inbox-only');
});

test('exactly-once — a duplicate activation (NATS event + reconciler sweep) wakes the agent once', async () => {
  const { server, published } = await makeServer();
  const entry = { ...ENTRY, widgetId: `connect.${AGENT}.hubspot`, createdAt: 222 };

  await server.fireContinuationActivated('hubspot', entry); // NATS event path
  await server.fireContinuationActivated('hubspot', entry); // reconciler sweep, same entry

  const directWakes = published.filter((p) => p.subject === inboxSubject(AGENT));
  assert.equal(directWakes.length, 1, 'the duplicate fire is claimed by firedContinuations — the agent is woken exactly once (was the duplicate [connector_activated] bug)');
});

test('revocation also DIRECTLY wakes the agent so it can react (re-suggest / pivot)', async () => {
  const { server, published } = await makeServer();
  await server.fireContinuationRevoked('hubspot', ENTRY);

  const directWakes = published.filter((p) => p.subject === inboxSubject(AGENT));
  assert.equal(directWakes.length, 1, 'revocation must also reach the agent inbox directly');
  const wake = directWakes[0].msg;
  assert.equal(wake.from, 'system.connector');
  assert.notEqual(wake.from, AGENT);
  assert.equal(wake.wakeAuthorized, true);
  assert.match(wake.content, /\[connector_revoked\] HubSpot was revoked/);
});

test('the ONLY delivery is the direct wake — activation makes no channel post at all', async () => {
  // The resume wake is now the sole side effect: the agent does not post or flip a connect card, so
  // the only publish is the direct inbox wake to THIS agent. (A channel post can't wake an agent
  // anyway — that was the original dead-resume bug.)
  const { server, published } = await makeServer();
  await server.fireContinuationActivated('hubspot', ENTRY);

  const directWakes = published.filter((p) => p.subject === inboxSubject(AGENT));
  assert.equal(directWakes.length, 1, 'the direct wake fires');
  const nonWakePublishes = published.filter((p) => p.subject !== inboxSubject(AGENT));
  assert.equal(nonWakePublishes.length, 0, 'no other publish — no channel post, no widget flip');
});
