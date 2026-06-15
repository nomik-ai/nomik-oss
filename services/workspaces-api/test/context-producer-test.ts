// test:context-producer — the genesis graph PRODUCER (spec §6 "Born"): the onboarding sweep persists
// the resolved graph (entities + name facts + discovered contexts + membership), so the read surfaces
// (project()'s graph/profile, the contexts to confirm) read REAL data instead of empty.
//
// Hermetic (no DB): the pure entity derivation + the persist orchestration through fake ports.
//
//   tsx test/context-producer-test.ts

import {
  deriveEntities, GenesisGraphPersistence, MAX_GENESIS_ENTITIES,
  type RecordsPort, type GraphPort, type ContextPersistPort, type SeedPort,
} from '../src/modules/context/application/GenesisGraphPersistence';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SenderProfile, MessageMeta } from '../src/modules/context/domain/sweep';
import type { ContextRow } from '../src/modules/context/domain/types';
import { CONTEXT_SYSTEM_OBJECT_TYPES } from '../src/modules/records/domain/fieldSchema';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const OWNER = 'me@example.com';
const sender = (p: Partial<SenderProfile> & Pick<SenderProfile, 'email' | 'role'>): SenderProfile => ({
  emails: [p.email], domain: p.email.split('@')[1] ?? 'x.com', name: p.email.split('@')[0], inbound: 1, outbound: 0,
  replied: false, bulk: false, firstSeen: 0, lastSeen: 0, sensitivity: 'normal', bucket: 'business', relationRole: 'contact', human: true, noise: false, priority: 1, ...p,
});

// ── deriveEntities (pure) ────────────────────────────────────────────────────
console.log('\n# deriveEntities — entities from the swept senders');
{
  const senders: SenderProfile[] = [
    sender({ email: OWNER, role: 'person', priority: 99 }),                          // the owner → dropped (the YOU node)
    sender({ email: 'noise@promo.com', role: 'bulk', bulk: true, noise: true }),     // noise → dropped
    sender({ email: 'client@acme.co', role: 'organization', priority: 5 }),
    sender({ email: 'friend@home.fr', role: 'person', priority: 9, replied: true }),
    sender({ email: 'client@acme.co', role: 'organization', priority: 3 }),          // dup email → deduped
  ];
  const drafts = deriveEntities(senders, OWNER);
  ok(drafts.length === 2, 'owner + noise + duplicate dropped → two entities');
  ok(drafts[0].email === 'friend@home.fr', 'highest-priority sender first');
  ok(drafts.find((d) => d.email === 'friend@home.fr')!.objectType === 'person', 'a person sender → person entity');
  ok(drafts.find((d) => d.email === 'client@acme.co')!.objectType === 'organization', 'an org sender → organization entity');
  ok(drafts.find((d) => d.email === 'friend@home.fr')!.trust === 'known', 'a replied sender → known trust (inbound)');
}

// ── persist (orchestration through fake ports) ───────────────────────────────
console.log('\n# persist — entities + name facts + contexts + membership');
function makePorts(existingContexts: ContextRow[] = []) {
  const calls = { defineObjectType: 0, createRecord: 0, addEdge: 0, createContext: 0, addMembership: 0, seed: 0 };
  const recorded: Array<{ objectType: string; fields: Record<string, unknown> }> = [];
  let recN = 0, ctxN = 0;
  const records: RecordsPort = {
    defineObjectType: async () => { calls.defineObjectType++; return {}; },
    createRecord: async (i) => { calls.createRecord++; recorded.push({ objectType: i.objectType, fields: i.fields }); return { id: `rec-${++recN}` }; },
  };
  const graph: GraphPort = { addEdge: async () => { calls.addEdge++; return { id: `e-${calls.addEdge}` }; } };
  const ctx: ContextPersistPort = {
    listContexts: async () => existingContexts,
    createContext: async (i) => { calls.createContext++; return { id: `ctx-${++ctxN}`, label: i.label, kind: i.kind, status: 'proposed', ownerPrincipalId: i.ownerPrincipalId ?? null, sensitivityDefault: 'normal', confidence: i.confidence ?? 0.5, workspaceRef: null, mergedInto: null, discovery: {}, validFrom: '', validTo: null, createdAt: '', updatedAt: '' }; },
    addMembership: async () => { calls.addMembership++; return { created: true }; },
  };
  const seed: SeedPort = { seed: async () => { calls.seed++; return { seeded: ['person', 'organization'] }; } };
  return { records, graph, ctx, seed, calls, recorded };
}

// The DB validation trigger (mig 196) rejects any record whose `fields` carry a key outside the object_type's
// CLOSED schema, or omit a required one. The fake createRecord can't enforce that — so we assert it here.
// This is the guard the producer's silent "could not save your map" persist-failure needed (it sent
// {email, domain} for `person`, which has neither key → every persist failed → empty graph + empty dossiers).
function assertSchemaValid(recorded: Array<{ objectType: string; fields: Record<string, unknown> }>): void {
  let bad = 0;
  for (const r of recorded) {
    const t = CONTEXT_SYSTEM_OBJECT_TYPES.find((x) => x.key === r.objectType);
    if (!t) { bad++; console.log(`    ✗ unknown object_type ${r.objectType}`); continue; }
    const allowed = new Set(t.fields.map((f) => f.key));
    const required = t.fields.filter((f) => f.required).map((f) => f.key);
    for (const k of Object.keys(r.fields)) if (!allowed.has(k)) { bad++; console.log(`    ✗ ${r.objectType}: unknown field "${k}" (closed schema rejects it)`); }
    for (const k of required) if (r.fields[k] === undefined) { bad++; console.log(`    ✗ ${r.objectType}: missing required field "${k}"`); }
  }
  ok(bad === 0, 'every persisted record matches its object_type CLOSED schema (the mig-196 trigger would accept it)');
}

const metas: MessageMeta[] = [
  { id: 'm1', threadId: 't1', headers: { from: 'ap@acme.co', to: `${OWNER}, billing@acme.co` } },
  { id: 'm2', threadId: 't1', headers: { from: 'billing@acme.co', to: OWNER } },
  { id: 'm3', threadId: 't2', headers: { from: 'friend@home.fr', to: OWNER } },
];
const senders: SenderProfile[] = [
  sender({ email: 'ap@acme.co', role: 'organization', priority: 6 }),
  sender({ email: 'billing@acme.co', role: 'organization', priority: 5 }),
  sender({ email: 'friend@home.fr', role: 'person', bucket: 'personal', priority: 8, replied: true }),
];

(async () => {
  {
    const p = makePorts([]);
    const uc = new GenesisGraphPersistence(p.records, p.graph, p.ctx, p.seed);
    const r = await uc.persist({ senders, metas, myEmail: OWNER, myName: 'Me', ownerPrincipalId: 'owner-1' });
    ok(!r.skipped, 'a fresh workspace is NOT skipped');
    ok(p.calls.seed === 1, 'system object types are seeded once');
    ok(r.entities === 3 && p.calls.createRecord === 3, 'one record per sender (3)');
    assertSchemaValid(p.recorded);
    ok(p.recorded.some((x) => x.objectType === 'person' && 'primary_email' in x.fields && !('email' in x.fields)), 'a person record uses primary_email (the schema key), never the bare `email`');
    ok(p.recorded.some((x) => x.objectType === 'organization' && 'domain' in x.fields && !('email' in x.fields)), 'an organization record uses domain, never `email` (not in its schema)');
    // CONTRACT: the entity RESOLVER must read the SAME keys the producer WRITES, or comprehension can never
    // find its counterpart (the bug that silently starved every dossier of money/deadlines/summaries).
    const resolverSrc = readFileSync(join(__dirname, '..', 'src/modules/context/infrastructure/PostgresEntityResolver.ts'), 'utf8');
    ok(/primary_email/.test(resolverSrc) && /fields->>'domain'/.test(resolverSrc) && !/fields->>'email'/.test(resolverSrc),
      'the entity resolver resolves by primary_email + domain (the schema keys), never the non-existent `email`');
    ok(r.facts === 3, 'a display_name fact (edge) per entity — the label project() reads');
    ok(r.relations === 3, 'a relation_role fact per entity — the proposed typed node (P2c)');
    ok(r.links === 1, 'co-participants on a shared thread → a co_participant edge (P2c the web)');
    ok(p.calls.addEdge === r.facts + r.relations + r.links, 'every graph edge accounted for (display_name + role + links)');
    ok(r.contexts >= 0 && p.calls.createContext === r.contexts, 'discovered communities persisted as proposed contexts');
    ok(r.memberships >= 0 && r.memberships <= p.calls.addMembership, 'members tagged into their contexts (record_contexts)');
  }

  // Idempotency — a workspace that already has contexts is left to the daily sweep, never re-persisted.
  {
    const existing: ContextRow[] = [{ id: 'c0', label: 'Personal', kind: 'personal', status: 'active', ownerPrincipalId: 'owner-1', sensitivityDefault: 'normal', confidence: 1, workspaceRef: null, mergedInto: null, discovery: {}, validFrom: '', validTo: null, createdAt: '', updatedAt: '' }];
    const p = makePorts(existing);
    const uc = new GenesisGraphPersistence(p.records, p.graph, p.ctx, p.seed);
    const r = await uc.persist({ senders, metas, myEmail: OWNER, myName: 'Me', ownerPrincipalId: 'owner-1' });
    ok(r.skipped && p.calls.createRecord === 0 && p.calls.seed === 0, 'already-onboarded workspace → skipped, zero writes (idempotent)');
  }

  ok(MAX_GENESIS_ENTITIES === 500, 'the onboarding persist is bounded (top-500 senders that matter)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
