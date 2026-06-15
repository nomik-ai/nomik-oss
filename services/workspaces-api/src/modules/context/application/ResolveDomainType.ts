// 🔵 APPLICATION LAYER — the domain-type RESOLVER: the authority order that demotes the word dictionaries
// to a cold-start fallback. For a domain it layers, strongest-first:
//   owner-confirmed verdict (the per-user learned lexicon)  >  model verdict (DeepSeek, cached)
//     >  deterministic signals (TLD/pattern)  >  a language-bound WORD match  >  unknown.
// The store (DomainTypeStore) holds the confirmed/model verdicts; `typeFromSignals` supplies the rest. A
// proposed verdict is recorded so the next of the domain's thousands of mails reuses it (the cost hinge).

import { typeFromSignals, strongerVerdict, type DomainSignals, type DomainVerdict, type DomainType } from '../domain/domainType';

export interface StoredVerdict { type: DomainType; confidence: number; source: string; status: 'proposed' | 'confirmed' | 'dismissed'; }

export interface DomainTypeStore {
  getMany(domains: string[]): Promise<Map<string, StoredVerdict>>;
  upsert(domain: string, v: DomainVerdict): Promise<void>;
  setStatus(domain: string, status: 'confirmed' | 'dismissed'): Promise<{ updated: boolean }>;
}

/** Resolve a single domain's type, store-first. A confirmed store verdict (owner) is authoritative; a
 *  model verdict beats the deterministic signals; the word fallback is the weakest. Pure given the store. */
export function resolveVerdict(stored: StoredVerdict | undefined, signals: DomainSignals): DomainVerdict {
  const structural = typeFromSignals(signals);
  if (!stored || stored.status === 'dismissed') return structural;
  const storeVerdict: DomainVerdict = {
    type: stored.type,
    confidence: stored.confidence,
    source: stored.status === 'confirmed' ? 'owner' : (stored.source === 'model' ? 'model' : (stored.source as DomainVerdict['source'])),
  };
  return strongerVerdict(structural, storeVerdict);
}

/** Resolve types for a batch of domains, then RECORD any verdict the deterministic signals derived that the
 *  store didn't already have (so the cache fills as the sweep runs; the model enriches unknowns separately). */
export async function resolveDomainTypes(
  store: DomainTypeStore,
  inputs: ReadonlyArray<{ domain: string; signals: DomainSignals }>,
): Promise<Map<string, DomainVerdict>> {
  const domains = [...new Set(inputs.map((i) => i.domain.toLowerCase()).filter(Boolean))];
  const stored = await store.getMany(domains);
  const out = new Map<string, DomainVerdict>();
  for (const { domain, signals } of inputs) {
    const key = domain.toLowerCase();
    if (out.has(key)) continue;
    const v = resolveVerdict(stored.get(key), signals);
    out.set(key, v);
    // Seed the cache with a confident structural verdict the store is missing (never overwrite a stored one).
    if (!stored.has(key) && v.type !== 'unknown' && v.source !== 'word') await store.upsert(key, v);
  }
  return out;
}
