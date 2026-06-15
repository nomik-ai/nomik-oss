// test:context-dossier — P3/B+C the engagement dossier (the group's inside). Pure + hermetic. Proves:
// assembleDossier folds a context's PROJECTED graph (the clamped read, never raw) into people-with-roles +
// money + deadlines + summaries + document count; the data-derived headline stands without a model; and
// buildDossier adds the model "where it stands + next move" via the injected synthesizer (graceful without).
//
//   tsx test/context-dossier-test.ts

import { assembleDossier, dossierLine, dossierSignature } from '../src/modules/context/domain/dossier';
import { deriveScope, type ProjectedView } from '../src/modules/context/domain/projection';
import { buildDossier, type DossierCache } from '../src/modules/context/application/BuildDossier';
import { FakeDossierSynthesizer, type DossierSynthesis, type DossierSynthInput } from '../src/modules/context/application/DossierSynthesizer';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

const edge = (subject: string, predicate: string, value: string | null, object: string | null = null) => ({ id: `${subject}-${predicate}`, subject, predicate, object, value });
const view = {
  scope: {}, contexts: ['c1'], counts: { entities: 2, edges: 7, knowledge: 0 },
  entities: [{ recordId: 'e1', objectType: 'person', contexts: ['c1'] }, { recordId: 'e2', objectType: 'organization', contexts: ['c1'] }],
  edges: [
    edge('e1', 'display_name', 'GaëL LE FAOU'),
    edge('e1', 'relation_role', 'vendor'),
    edge('e1', 'open_amount', 'MUR 45,000 · from INV-1042.pdf'),
    edge('e1', 'deadline', '2026-04-30 · from INV-1042.pdf'),
    edge('e1', 'relationship_summary', 'The Lebruns withhold the MUR 45,000 deposit pending the move-out report.'),
    edge('e1', 'document', 'INV-1042.pdf · invoice'),
    edge('e1', 'document', 'id (held)'),
    edge('e1', 'mentions', 'Ravi (plombier)'),
    edge('e1', 'mentions', 'MB Immobilier'),
    edge('e2', 'display_name', 'MB Immobilier'),
  ],
  knowledge: [], clamp: { contextsDropped: [], hopsClamped: 0 },
} as unknown as ProjectedView;

// ── assemble ──
console.log('\n# assembleDossier — the group inside');
const d = assembleDossier(view);
ok(d.people.length === 2 && d.people[0].name === 'GaëL LE FAOU' && d.people[0].role === 'vendor', 'people are named + role\'d from the projected edges', JSON.stringify(d.people));
ok(d.money.length === 1 && /from INV-1042\.pdf/.test(d.money[0]), 'open money (incl. the invoice-PDF source) is folded in', d.money.join(','));
ok(d.deadlines.length === 1 && d.summaries.length === 1 && d.documents.length === 2, 'deadlines + summaries + documents fold in', `dl=${d.deadlines.length} s=${d.summaries.length} docs=${d.documents.length}`);
ok(d.documents.includes('INV-1042.pdf · invoice') && d.documents.includes('id (held)'), 'the documents are NAMED (invoice surfaced; sensitive ID held — no raw filename)', d.documents.join(','));
ok(d.mentions.includes('Ravi (plombier)') && !d.mentions.some((m) => /MB Immobilier/.test(m)), 'third-party mentions surface (Ravi) but a mention that is already a named member (MB Immobilier) is dropped', d.mentions.join(','));
ok(/2 parties/.test(dossierLine(d)) && /2 documents/.test(dossierLine(d)), 'the headline is data-derived (counts + money), not a template', dossierLine(d));
ok(d.comprehended === true, 'a context with comprehension facts (money/summary/…) is marked READ closely');

// ── coverage: a STRUCTURAL-only context (people known, threads not yet read) ──
console.log('\n# assembleDossier — coverage signal (structural-only vs comprehended)');
const structuralView = {
  scope: {}, contexts: ['c2'], counts: { entities: 1, edges: 2, knowledge: 0 },
  entities: [{ recordId: 'e9', objectType: 'person', contexts: ['c2'] }],
  edges: [edge('e9', 'display_name', 'Camille Roy'), edge('e9', 'relation_role', 'contact')],
  knowledge: [], clamp: { contextsDropped: [], hopsClamped: 0 },
} as unknown as ProjectedView;
const sd = assembleDossier(structuralView);
ok(sd.people.length === 1 && sd.comprehended === false, 'people-known-but-not-read → comprehended=false (display_name/relation_role are structural)', `people=${sd.people.length} comp=${sd.comprehended}`);

// ── build (with + without the model) ──
void (async () => {
  console.log('\n# buildDossier — narrative on the clamped projection');
  const full = await buildDossier({ label: 'Apartment deposit', project: async () => view, synthesizer: new FakeDossierSynthesizer() });
  ok(!!full.whereItStands && !!full.nextMove && full.people.length === 2, 'with a synthesizer: where-it-stands + next-move on top of the assembly');
  ok(full.headline.includes('parties'), 'the data headline is always present');

  const bare = await buildDossier({ label: 'Apartment deposit', project: async () => view, synthesizer: null });
  ok(!bare.whereItStands && bare.headline.includes('parties'), 'no model key → graceful: the data dossier stands, no narrative');

  // structural-only context → the model is NOT asked to narrate (no inventing an arc from people alone)
  let structSynthCalls = 0;
  const structSynth = new FakeDossierSynthesizer((i: DossierSynthInput) => { structSynthCalls += 1; return { whereItStands: `${i.label}`, nextMove: 'x' }; });
  const struct = await buildDossier({ label: 'Camille', project: async () => structuralView, synthesizer: structSynth });
  ok(structSynthCalls === 0 && !struct.whereItStands && struct.comprehended === false, 'a structural-only dossier is NOT narrated (no hallucinated arc); coverage=false flows to the client', `calls=${structSynthCalls}`);

  // ── cache: unchanged facts → DB read (no model call); changed facts → re-synthesize ──
  console.log('\n# buildDossier — narrative cache (mig 243): synthesize once, reuse until facts move');
  ok(dossierSignature(assembleDossier(view)) === dossierSignature(assembleDossier(view)), 'the fact signature is stable + deterministic');
  const store = new Map<string, { sig: string; s: DossierSynthesis }>();
  const cache: DossierCache = {
    get: async (cid, sig) => { const e = store.get(cid); return e && e.sig === sig ? e.s : null; },
    put: async (cid, sig, s) => { store.set(cid, { sig, s }); },
  };
  let synthCalls = 0;
  const counting = new FakeDossierSynthesizer((i: DossierSynthInput) => { synthCalls += 1; return { whereItStands: `${i.label} stands`, nextMove: 'Act.' }; });
  const args = { label: 'Apartment deposit', contextId: 'c1', project: async () => view, synthesizer: counting, cache };
  const a = await buildDossier(args);
  ok(synthCalls === 1 && !!a.whereItStands, 'first open: cache MISS → the model synthesizes once + is cached', `calls=${synthCalls}`);
  const b = await buildDossier(args);
  ok(synthCalls === 1 && b.whereItStands === a.whereItStands, 'second open, same facts: cache HIT → no model call', `calls=${synthCalls}`);

  // facts move (a new deadline) → new signature → re-synthesize
  const view2 = { ...view, edges: [...view.edges, edge('e1', 'deadline', '2026-05-15 · final notice')] } as unknown as ProjectedView;
  await buildDossier({ ...args, project: async () => view2 });
  ok(synthCalls === 2, 'facts changed → signature changes → cache MISS → re-synthesize', `calls=${synthCalls}`);

  // ── owner-curation visibility: PROPOSED is owner-only — an agent is NEVER widened (fail-closed) ──
  console.log('\n# deriveScope — includeProposed is owner-curation only (the dossier visibility gate)');
  const OWNER = 'owner-1';
  const ownerScope = deriveScope({ principal: { id: OWNER, type: 'human' }, mandate: { contexts: ['c1'], ownerPrincipalId: OWNER, includeProposed: true } });
  ok(ownerScope.includeProposed === true, 'the human OWNER curating a dossier → includeProposed honored (sees proposed)');
  const agentScope = deriveScope({ principal: { id: 'agent-9', type: 'agent' }, mandate: { contexts: ['c1'], ownerPrincipalId: OWNER, includeProposed: true } });
  ok(agentScope.includeProposed === false, 'an AGENT asking for includeProposed is REFUSED → active-only (fail-closed, RD2)');
  const nonOwnerScope = deriveScope({ principal: { id: 'other-human', type: 'human' }, mandate: { contexts: ['c1'], ownerPrincipalId: OWNER, includeProposed: true } });
  ok(nonOwnerScope.includeProposed === false, 'a non-owner human is NOT widened to proposed (only the graph owner curates)');
  // sensitivity: the dossier passes ceiling 'sensitive' so the OWNER sees the inside of their own
  // household/personal context; a non-owner is still §10.4-a clamped (excludeOwnerOnly drops personal/sensitive).
  const ownerSens = deriveScope({ principal: { id: OWNER, type: 'human' }, mandate: { contexts: ['c1'], ownerPrincipalId: OWNER, sensitivityCeiling: 'sensitive' } });
  ok(ownerSens.sensitivityCeiling === 'sensitive' && ownerSens.excludeOwnerOnly === false, 'the OWNER reaches their own sensitive/personal context dossier (no §10.4-a self-clamp)');
  ok(nonOwnerScope.excludeOwnerOnly === true, 'a non-owner is §10.4-a clamped — personal/sensitive contexts stay owner-only');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
