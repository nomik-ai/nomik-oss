// test:context-domaintype — the dictionary-killer SEAM. Pure: the typer (evidence-first, word demoted) +
// the resolver's authority order (owner-confirmed > model > TLD/pattern > word > unknown). Proves a stored
// MODEL/OWNER verdict supersedes the language-bound word match — the words are now cold-start fallback only.
//
//   tsx test/context-domaintype-test.ts

import { typeFromSignals, sensitivityForType, strongerVerdict } from '../src/modules/context/domain/domainType';
import { resolveVerdict, resolveDomainTypes, type DomainTypeStore, type StoredVerdict } from '../src/modules/context/application/ResolveDomainType';
import { typeDomains, FakeDomainTyper } from '../src/modules/context/application/TypeDomains';
import type { DomainVerdict } from '../src/modules/context/domain/domainType';

// In-memory store mirroring PostgresDomainTypeStore's semantics (proposed upserts; confirmed/dismissed immutable).
class MemStore implements DomainTypeStore {
  m = new Map<string, StoredVerdict>();
  async getMany(ds: string[]) { const o = new Map<string, StoredVerdict>(); for (const d of ds) { const v = this.m.get(d.toLowerCase()); if (v) o.set(d.toLowerCase(), v); } return o; }
  async upsert(domain: string, v: DomainVerdict) { const k = domain.toLowerCase(); const ex = this.m.get(k); if (ex && ex.status !== 'proposed') return; this.m.set(k, { type: v.type, confidence: v.confidence, source: v.source, status: 'proposed' }); }
  async setStatus(domain: string, status: 'confirmed' | 'dismissed') { const v = this.m.get(domain.toLowerCase()); if (v && v.status === 'proposed') { v.status = status; return { updated: true }; } return { updated: false }; }
}

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); } };

console.log('\n# the typer — strongest evidence wins, a WORD is the weakest');
ok(typeFromSignals({ academic: true }).type === 'school' && typeFromSignals({ academic: true }).source === 'tld', 'TLD → school (strong)');
ok(typeFromSignals({ saasBehaviour: true }).type === 'saas', 'recurring+automated → saas (pattern)');
ok(typeFromSignals({ bankWord: true }).source === 'word' && typeFromSignals({ bankWord: true }).confidence <= 0.4, 'a bank WORD is a low-confidence word verdict (cold-start only)');
ok(typeFromSignals({}).type === 'unknown', 'no evidence → unknown (defer to model/owner)');
ok(sensitivityForType('bank') === 'financial' && sensitivityForType('health') === 'sensitive', 'type → sensitivity tier');
ok(strongerVerdict({ type: 'bank', confidence: 0.4, source: 'word' }, { type: 'saas', confidence: 0.9, source: 'model' }).type === 'saas', 'a model verdict beats a word verdict');

console.log('\n# the resolver — the authority order (the demotion)');
const sig = (over = {}) => ({ bankWord: true, ...over }); // word says "bank"
ok(resolveVerdict(undefined, sig()).source === 'word', 'no stored verdict → the cold-start word stands (but flagged source=word)');
ok(resolveVerdict({ type: 'saas', confidence: 0.8, source: 'model', status: 'proposed' }, sig()).type === 'saas', 'a stored MODEL verdict supersedes the word match');
ok(resolveVerdict({ type: 'consumer', confidence: 0.9, source: 'model', status: 'confirmed' }, sig()).source === 'owner', 'an owner-CONFIRMED verdict is authoritative (the learned lexicon)');
ok(resolveVerdict({ type: 'bank', confidence: 0.9, source: 'model', status: 'dismissed' }, sig()).source === 'word', 'a DISMISSED verdict is ignored → falls back to structural');

console.log('\n# the resolver seeds the cache (fake store)');
(async () => {
  const upserts: Array<{ domain: string; v: DomainVerdict }> = [];
  const store: DomainTypeStore = {
    getMany: async () => new Map<string, StoredVerdict>(),
    upsert: async (domain, v) => { upserts.push({ domain, v }); },
    setStatus: async () => ({ updated: false }),
  };
  const res = await resolveDomainTypes(store, [
    { domain: 'MIT.edu', signals: { academic: true } },
    { domain: 'acme.com', signals: { bankWord: true } }, // only a word → NOT seeded (too weak)
  ]);
  ok(res.get('mit.edu')?.type === 'school', 'resolver lower-cases + resolves');
  ok(upserts.some((u) => u.domain === 'mit.edu') && !upserts.some((u) => u.domain === 'acme.com'),
    'a confident structural verdict seeds the cache; a mere word match does NOT (stays cold-start)', upserts.map((u) => u.domain).join(','));

  console.log('\n# model-typed-per-domain + cached + learned (typeDomains)');
  const mstore = new MemStore();
  const typer = new FakeDomainTyper({ 'paystack.io': { type: 'bank', confidence: 0.9 } });
  // mit.edu types structurally (school, no model call); paystack.io is structurally unknown → model types it.
  const r1 = await typeDomains({ store: mstore, typer, inputs: [{ domain: 'mit.edu' }, { domain: 'paystack.io' }] });
  ok(r1.get('mit.edu')?.source === 'tld', 'a TLD-typeable domain never needs the model');
  ok(r1.get('paystack.io')?.type === 'bank' && r1.get('paystack.io')?.source === 'model', 'an unknown domain is typed by the model (any language, no word list)');
  ok(mstore.m.get('paystack.io')?.status === 'proposed', 'the model verdict is CACHED as proposed (reused across all its mail)');

  // second pass, NO typer — the cached verdict is reused (the cost hinge: typed once, reused thousands of times).
  const r2 = await typeDomains({ store: mstore, typer: null, inputs: [{ domain: 'paystack.io' }] });
  ok(r2.get('paystack.io')?.type === 'bank', 'the cache is reused on the next sweep with zero model calls');

  // the owner CONFIRMS it → it becomes the authoritative learned lexicon (source owner, beats everything).
  await mstore.setStatus('paystack.io', 'confirmed');
  const r3 = await typeDomains({ store: mstore, typer: null, inputs: [{ domain: 'paystack.io' }] });
  ok(r3.get('paystack.io')?.source === 'owner', 'an owner-confirmed verdict is the learned lexicon (authoritative)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
