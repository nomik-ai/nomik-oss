// 🔵 APPLICATION LAYER — P3/D model-enrich org domains ONCE, cached. For the sweep's org domains (skip
// consumer providers), ask the model who the company is + what they are TO the owner, store it, and reuse
// across all that domain's mail (the dictionary-killer pattern, now for identity). Port-injected → hermetic.

import { domainLabel } from '../domain/mail';
import { hasEnrichment, type CompanyEnrichment } from '../domain/companyEnrichment';

/** The model seam — given a domain + its coarse type + sample subjects, return its company identity. */
export interface CompanyEnricher {
  enrich(input: { domain: string; type: string; samples: string[] }): Promise<CompanyEnrichment | null>;
}

export class FakeCompanyEnricher implements CompanyEnricher {
  constructor(private readonly by: Record<string, CompanyEnrichment>) {}
  async enrich(input: { domain: string }): Promise<CompanyEnrichment | null> { return this.by[input.domain.toLowerCase()] ?? null; }
}

/** The store slice the enrichment needs — which org domains still lack enrichment, and how to save it. */
export interface EnrichmentStore {
  domainsNeedingEnrichment(domains: string[]): Promise<string[]>;
  setEnrichment(domain: string, e: CompanyEnrichment): Promise<void>;
}

export interface EnrichCandidate { domain: string; type: string; samples?: string[] }

/** Enrich the un-enriched org domains (bounded, cached). Returns how many were newly enriched. */
export async function enrichCompanies(args: { store: EnrichmentStore; enricher: CompanyEnricher | null; candidates: ReadonlyArray<EnrichCandidate>; maxCalls?: number }): Promise<number> {
  const { store, enricher, candidates, maxCalls = 8 } = args;
  if (!enricher) return 0;
  // Skip consumer providers — a person's gmail is not a "provider". Everything else is a candidate org.
  const orgs = candidates.filter((c) => c.type !== 'consumer' && c.domain);
  const need = new Set(await store.domainsNeedingEnrichment(orgs.map((c) => c.domain.toLowerCase())));
  let n = 0;
  for (const c of orgs) {
    if (n >= maxCalls) break;
    if (!need.has(c.domain.toLowerCase())) continue;
    let e: CompanyEnrichment | null = null;
    try { e = await enricher.enrich({ domain: c.domain, type: c.type, samples: c.samples ?? [] }); } catch { e = null; }
    if (hasEnrichment(e)) { await store.setEnrichment(c.domain, e!); n += 1; }
  }
  return n;
}

// ── the Providers view — "who runs your life" ────────────────────────────────────────────────────────
export interface ProviderRow { domain: string; type: string; status: string; enrichment: CompanyEnrichment | null }
export interface Provider { domain: string; name: string; type: string; functionInLife: string | null; industry: string | null; country: string | null; confirmed: boolean }

/** Shape the stored type+enrichment rows into the Providers list (named, function-in-life first). Pure. */
export function providersFrom(rows: readonly ProviderRow[]): Provider[] {
  return rows
    .filter((r) => r.type !== 'consumer')
    .map((r): Provider => ({
      domain: r.domain,
      name: r.enrichment?.legalName || domainLabel(r.domain),
      type: r.type,
      functionInLife: r.enrichment?.functionInLife ?? null,
      industry: r.enrichment?.industry ?? null,
      country: r.enrichment?.country ?? null,
      confirmed: r.status === 'confirmed',
    }))
    .sort((a, b) => Number(!!b.functionInLife) - Number(!!a.functionInLife) || a.name.localeCompare(b.name));
}
