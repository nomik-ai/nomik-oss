#!/usr/bin/env tsx
// next-UX frame f10 — the Goal HUB feed/crew ●/▢ accountability marker, the PURE core.
//
// The four feed legs + the crew store the actor four different ways (the records-U3 trap, generalized).
// This gate proves the normalize → resolve pipeline absorbs every shape correctly and TOTALLY (no input
// throws), with the two careful cases the design hinges on:
//   1. trigger_source has DRIFTED — `agent:<uuid>` is a PRINCIPAL id on live rows but an AGENT id on
//      legacy rows; toFeedActor must resolve either way (cross-checks both key columns).
//   2. an unresolvable actor degrades to a NEUTRAL system marker — never a false ▢ 'human' (which would
//      misattribute an agent's action, the exact bug this closes).
//
// Hermetic — no DB, no network. Run: pnpm --filter @agentworkspace/workspaces-api run test:goal-feed-actor

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  actorLookupKeys,
  normalizeActorRef,
  toFeedActor,
  type ActorRef,
  type PrincipalMaps,
  type PrincipalRow,
} from '../src/domain/actor';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const PID = U(1); // a human's principal id
const APID = U(2); // an agent's principal id
const AGID = U(3); // that agent's agent_id
const UID = U(4); // the human's user_id

const human: PrincipalRow = { id: PID, agentId: null, userId: UID, type: 'human', displayName: 'Alice Martin' };
const agent: PrincipalRow = { id: APID, agentId: AGID, userId: null, type: 'agent', displayName: 'Nomik' };
const noName: PrincipalRow = { id: U(5), agentId: U(6), userId: null, type: 'agent', displayName: '  ' };

const maps: PrincipalMaps = {
  byId: new Map([[human.id, human], [agent.id, agent], [noName.id, noName]]),
  byAgent: new Map([[agent.agentId!, agent], [noName.agentId!, noName]]),
  byUser: new Map([[human.userId!, human]]),
};

// ── normalizeActorRef: every leg + every trigger prefix ───────────────────────────────────────────

test('the four legs normalize to the right via', () => {
  assert.deepEqual(normalizeActorRef('agent', AGID), { via: 'agent', id: AGID }, 'task leg (board_task.created_by = agentId)');
  assert.deepEqual(normalizeActorRef('principal', PID), { via: 'principal', id: PID }, 'approval leg (requester/approver = principal id)');
  assert.deepEqual(normalizeActorRef('principal', PID), { via: 'principal', id: PID }, 'learning leg, created_by_principal_id branch');
  assert.deepEqual(normalizeActorRef('agent', AGID), { via: 'agent', id: AGID }, 'learning leg, agent_id branch');
});

test('a missing or non-uuid leg value degrades to system, never throws', () => {
  assert.equal(normalizeActorRef('agent', null).via, 'system');
  assert.equal(normalizeActorRef('principal', '').via, 'system');
  assert.equal(normalizeActorRef('agent', 'p-crew-sentinel').via, 'system', 'the goal-hub-test sentinel owner');
  assert.equal(normalizeActorRef('principal', 'not-a-uuid').via, 'system');
});

test('trigger_source: the principal-bearing prefixes resolve to a principal ref', () => {
  // The live writer emits `${principal.type}:${principal.id}` — a PRINCIPAL id behind human:/agent:.
  assert.deepEqual(normalizeActorRef('trigger', `human:${PID}`), { via: 'principal', id: PID });
  assert.deepEqual(normalizeActorRef('trigger', `agent:${APID}`), { via: 'principal', id: APID });
  assert.deepEqual(normalizeActorRef('trigger', `replay:${PID}`), { via: 'principal', id: PID });
  assert.deepEqual(normalizeActorRef('trigger', `manual:${UID}`), { via: 'user', id: UID }, 'legacy manual:<userId>');
});

test('trigger_source: the non-human origins resolve to a labelled system ref', () => {
  assert.deepEqual(normalizeActorRef('trigger', 'schedule:0 9 * * *'), { via: 'system', id: null, origin: 'Schedule' });
  assert.deepEqual(normalizeActorRef('trigger', 'webhook:stripe.charge'), { via: 'system', id: null, origin: 'Webhook' });
  assert.deepEqual(normalizeActorRef('trigger', 'hook:ab12cd34'), { via: 'system', id: null, origin: 'Webhook' });
  assert.deepEqual(normalizeActorRef('trigger', 'sub_workflow:run-9'), { via: 'system', id: null, origin: 'Workflow' });
});

test('trigger_source: a prefixed id that is NOT a uuid is system (no laundering of garbage)', () => {
  assert.equal(normalizeActorRef('trigger', 'agent:not-a-uuid').via, 'system');
  assert.equal(normalizeActorRef('trigger', 'manual:42').via, 'system');
  assert.equal(normalizeActorRef('trigger', 'unknown-prefix:whatever').via, 'system');
  assert.equal(normalizeActorRef('trigger', 'manual').via, 'system', 'the goal-hub-test bare "manual"');
});

test('trigger_source: a bare uuid (no prefix) is best-effort a principal', () => {
  assert.deepEqual(normalizeActorRef('trigger', PID), { via: 'principal', id: PID });
});

// ── toFeedActor: resolution, the drift fallback, the honest unresolved marker ──────────────────────

test('a principal ref resolves to its kind + display name', () => {
  assert.deepEqual(toFeedActor({ via: 'principal', id: PID }, maps), { kind: 'human', label: 'Alice Martin', principalId: PID });
  assert.deepEqual(toFeedActor({ via: 'principal', id: APID }, maps), { kind: 'agent', label: 'Nomik', principalId: APID });
});

test('an agent ref resolves via agent_id', () => {
  assert.deepEqual(toFeedActor({ via: 'agent', id: AGID }, maps), { kind: 'agent', label: 'Nomik', principalId: APID },
    'board_task.created_by (an agent_id) → the agent, NOT a mislabelled human');
});

test('the trigger drift resolves either way (the careful case)', () => {
  // A legacy `agent:<agentId>` row normalizes to {via:'principal', id:<agentId>}; byId misses, so the
  // resolver falls back to byAgent and still lands the agent. Without the fallback this would mislabel.
  assert.deepEqual(toFeedActor({ via: 'principal', id: AGID }, maps), { kind: 'agent', label: 'Nomik', principalId: APID },
    'principal-ref carrying an agent_id (legacy trigger drift) → the agent via byAgent fallback');
});

test('a user ref resolves via user_id', () => {
  assert.deepEqual(toFeedActor({ via: 'user', id: UID }, maps), { kind: 'human', label: 'Alice Martin', principalId: PID });
});

test('a blank display name falls back to a kind word', () => {
  assert.equal(toFeedActor({ via: 'agent', id: noName.agentId! }, maps).label, 'Agent');
});

test('an unresolvable actor is a NEUTRAL system marker — never a false human', () => {
  const gone = toFeedActor({ via: 'agent', id: U(99) }, maps);
  assert.equal(gone.kind, 'system', 'removed/cross-tenant actor is not guessed as human');
  assert.equal(gone.label, 'Someone');
  assert.equal(gone.principalId, undefined);
});

test('a system ref keeps its origin label', () => {
  assert.deepEqual(toFeedActor({ via: 'system', id: null, origin: 'Schedule' }, maps), { kind: 'system', label: 'Schedule' });
  assert.deepEqual(toFeedActor({ via: 'system', id: null }, maps), { kind: 'system', label: 'System' });
});

// ── actorLookupKeys: the batched read's key split ─────────────────────────────────────────────────

test('lookup keys split principal/agent ids from user ids and dedupe', () => {
  const refs: ActorRef[] = [
    { via: 'principal', id: PID },
    { via: 'agent', id: AGID },
    { via: 'principal', id: PID }, // dup
    { via: 'user', id: UID },
    { via: 'system', id: null, origin: 'Schedule' },
  ];
  const { idKeys, userKeys } = actorLookupKeys(refs);
  assert.deepEqual([...idKeys].sort(), [AGID, PID].sort(), 'principal + agent ids share the id set (matched vs id OR agent_id)');
  assert.deepEqual(userKeys, [UID]);
});

test('an all-system batch needs no read', () => {
  const { idKeys, userKeys } = actorLookupKeys([{ via: 'system', id: null }, { via: 'system', id: null, origin: 'Webhook' }]);
  assert.equal(idKeys.length, 0);
  assert.equal(userKeys.length, 0);
});
