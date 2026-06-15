#!/usr/bin/env tsx
// COST GUARANTEE (no-pile-on) — ChannelService.ambientResponder + leadAgentId oracle fallback.
//
// An UN-@mentioned ambient post to a multi-agent #general must resolve to ONE accountable
// responder, never the whole roster. This is the routing half of the 2026-06-13 prod pile-on:
// the operator's un-addressed "catch up on my inbox" was answered by BOTH Nomik AND Lin — two
// independent triages, two divergent connect-Gmail cards, double cost. The gateway now narrows an
// un-addressed post via ambientResponder() (specialist-drives → oracle/lead → deterministic
// fallback). Deterministic unit test, no NATS. Mirrors T-fleet-undirected-ambient-single-responder.
//
// Run: pnpm --filter @agentworkspace/runtime-api exec tsx --test test/ambient-responder-test.ts

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChannelService } from '../src/infrastructure/messaging/ChannelService';

const WS = 'ws-ambient';
type Agent = { id: string; alias?: string; status?: string; role?: string; tags?: string[]; identity_text?: string; kind?: string };

function build(agents: Agent[]): ChannelService {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const roster: any = {
    roleOf: (_ws: string, id: string) => byId.get(id)?.role,
    personaOf: (_ws: string, id: string) => {
      const a = byId.get(id);
      return a ? { role: a.role, identity_text: a.identity_text, tags: a.tags, kind: a.kind } : undefined;
    },
    isResting: () => false,
  };
  const deps: any = {
    wsId: () => WS,
    aliasOf: (id: string) => byId.get(id)?.alias ?? id,
    isHuman: (id: string) => id.startsWith('hum-'),
    listAgents: async () => agents.map((a) => ({ id: a.id, alias: a.alias, status: a.status ?? 'online' })),
    channelSubject: (c: string) => c,
    notifyBoard: async () => {},
    attachReconstructedTraces: async (m: any) => m,
    forgetAgent: async () => {},
    publishSystem: async () => {},
  };
  return new ChannelService({} as any, {} as any, roster, {} as any, deps);
}

const globalCh: any = { id: 'global', kind: 'global', members: [] };
const INBOX = 'catch up on my inbox and tell me what needs a reply';

test('undirected ambient + 2 generic agents → the ORACLE owns it (exactly one, not both)', async () => {
  const svc = build([
    { id: 'a-nomik', alias: 'Nomik', role: 'oracle', kind: 'oracle' },
    { id: 'a-lin', alias: 'Lin', role: 'generalist' },
  ]);
  // No expertise match on a generic ask → falls through to the oracle (alias-match), deterministically.
  assert.equal(await svc.ambientResponder(globalCh, INBOX, 'hum-op', ['a-nomik', 'a-lin']), 'a-nomik');
  // Candidate order must not change the answer (it's the oracle, not list-order luck).
  assert.equal(await svc.ambientResponder(globalCh, INBOX, 'hum-op', ['a-lin', 'a-nomik']), 'a-nomik');
});

test('undirected ambient DOMAIN ask → the fitting SPECIALIST drives (oracle steps back)', async () => {
  const svc = build([
    { id: 'a-nomik', alias: 'Nomik', role: 'chief of staff' },
    { id: 'a-be', alias: 'Backend', role: 'backend engineer', tags: ['api', 'backend', 'workflows'] },
  ]);
  const one = await svc.ambientResponder(globalCh, 'the api is throwing 500s on the workflows endpoint', 'hum-op', ['a-nomik', 'a-be']);
  assert.equal(one, 'a-be'); // matchExperts scores the backend specialist; defers-to-specialist
});

test('single live candidate → that candidate (trivial cost guarantee)', async () => {
  const svc = build([{ id: 'a-solo', alias: 'Solo', role: 'engineer' }]);
  assert.equal(await svc.ambientResponder(globalCh, INBOX, 'hum-op', ['a-solo']), 'a-solo');
});

test('no oracle + no orchestrator role + generic ask → DETERMINISTIC top-tier fallback (never a coin-flip)', async () => {
  const svc = build([
    { id: 'a-z', alias: 'Zeta', role: 'engineer' },
    { id: 'a-a', alias: 'Alpha', role: 'engineer' },
  ]);
  const r1 = await svc.ambientResponder(globalCh, 'generic question with no expertise signal', 'hum-op', ['a-z', 'a-a']);
  const r2 = await svc.ambientResponder(globalCh, 'generic question with no expertise signal', 'hum-op', ['a-a', 'a-z']);
  assert.equal(r1, r2);     // order-independent
  assert.equal(r1, 'a-a');  // equal role tier → stable id tiebreak picks the min id
});

test('leadAgentId: the ORACLE is the global lead — detected by role/kind, NOT alias (the live bug)', async () => {
  // role='oracle' (the real shape). Note it does NOT match /orchestrat|lead/, and every specialist
  // here has role='lead' — exactly the live workspace where alias-detection collapsed onto Eng Manager.
  const byRole = build([
    { id: 'a-mgr', alias: 'Eng Manager', role: 'lead' },
    { id: 'a-be', alias: 'Backend Eng', role: 'lead' },
    { id: 'a-nomik', alias: 'Nomik', role: 'oracle' },
  ]);
  assert.equal(await byRole.leadAgentId(), 'a-nomik');

  // kind='oracle' even when the role string is something else, and alias is a useless hash handle.
  const byKind = build([
    { id: 'a-mgr', alias: 'Eng Manager', role: 'lead' },
    { id: 'a-cos', alias: 'a1b2c3d4', role: 'chief of staff', kind: 'oracle' }, // alias = hash, kind wins
  ]);
  assert.equal(await byKind.leadAgentId(), 'a-cos');

  // No oracle live → an orchestrator/lead ROLE, DETERMINISTIC: lowest id among matches, never
  // iteration-order-dependent (the live Backend-Eng-vs-Eng-Manager flip).
  const noOracle = build([
    { id: 'a-z', alias: 'Zed', role: 'engineer' },          // not an orchestrator
    { id: 'a-m', alias: 'Manager', role: 'lead engineer' }, // orchestrator
    { id: 'a-b', alias: 'Boss', role: 'team lead' },        // orchestrator
  ]);
  assert.equal(await noOracle.leadAgentId(), 'a-b'); // min(a-b, a-m) — stable, order-independent
});

test('matchExperts: ties resolve by a STABLE id tiebreak, never by roster iteration order', async () => {
  // Two agents with the SAME single-tag match → tie → must pick the lower id every time.
  const svc = build([
    { id: 'a-2', alias: 'Two', role: 'engineer', tags: ['billing'] },
    { id: 'a-1', alias: 'One', role: 'engineer', tags: ['billing'] },
  ]);
  assert.deepEqual(await svc.matchExperts('billing question', 'hum-op'), ['a-1', 'a-2']);
});

test('matchExperts: whole-token stem matching — no substring noise, but real morphology still hits', async () => {
  const svc = build([{ id: 'a-x', alias: 'X', role: 'staff accountant', tags: ['invoicing', 'reconciliation'] }]);
  // Structural fix: a generic ask scores nothing. The old substring match let "a" hit st·a·ff and
  // "on" hit reconciliati·on — gone, because comparison is whole-token, not String.includes.
  assert.deepEqual(await svc.matchExperts(INBOX, 'hum-op'), []);
  assert.deepEqual(await svc.matchExperts('person on a team', 'hum-op'), []); // "on"/"a" never match
  // Stem overlap still works (no exact-match brittleness): "invoices" ↔ tag "invoicing",
  // "reconcile" ↔ tag "reconciliation", "accounting" ↔ role "accountant".
  assert.deepEqual(await svc.matchExperts('chase the unpaid invoices', 'hum-op'), ['a-x']);
  assert.deepEqual(await svc.matchExperts('reconcile the bank statement', 'hum-op'), ['a-x']);
  assert.deepEqual(await svc.matchExperts('who owns accounting', 'hum-op'), ['a-x']);
});

test('matchExperts: a LONE common identity-prose word does not route; a real ≥2-word expertise overlap does', async () => {
  const svc = build([
    // identity shares exactly ONE common word with the ask ("needs" ~ "needed") — must NOT route.
    // (Reproduces the live bug: "what NEEDS a reply" stem-matched "NEEDED" in a manager's bio and
    //  routed a generic inbox ask to Eng Manager instead of the oracle.)
    { id: 'a-mgr', alias: 'Mgr', role: 'lead', tags: ['management'],
      identity_text: 'Triage cross-team work; surface blockers up to the operator unless triage is needed.' },
    // a genuine comms specialist: TWO expertise words in identity ("inbox" + "reply") — must route.
    { id: 'a-cs', alias: 'CS', role: 'support',
      identity_text: 'You own the shared inbox; you reply to every customer.' },
  ]);
  const r = await svc.matchExperts('catch up on my inbox and tell me what needs a reply', 'hum-op');
  assert.ok(!r.includes('a-mgr'), 'a single common-word identity hit must not route');
  assert.deepEqual(r, ['a-cs']); // genuine 2-word expertise overlap still routes
});
