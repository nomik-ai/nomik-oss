// test:context-enrich — P3/D company enrichment + the Providers view. Hermetic (fake enricher + in-memory
// store). Proves: enrichCompanies enriches ORG domains once (skips consumer providers), bounded + cached;
// only a real enrichment is stored; and providersFrom shapes the typed+enriched rows into "who runs your
// life" (function-in-life first, consumer excluded, legal name → display name).
//
//   tsx test/context-enrich-test.ts

import { enrichCompanies, providersFrom, FakeCompanyEnricher, type EnrichmentStore, type ProviderRow } from '../src/modules/context/application/EnrichCompanies';
import type { CompanyEnrichment } from '../src/modules/context/domain/companyEnrichment';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string, extra = ''): void => {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? ` — ${extra}` : '')); }
};

// ── providersFrom — the view assembly ──
console.log('\n# providersFrom — who runs your life');
const rows: ProviderRow[] = [
  { domain: 'qonto.com', type: 'bank', status: 'confirmed', enrichment: { legalName: 'Qonto SAS', industry: 'business banking', country: 'France', functionInLife: 'your business bank' } },
  { domain: 'gmail.com', type: 'consumer', status: 'proposed', enrichment: null },                 // excluded
  { domain: 'acme-logistics.com', type: 'unknown', status: 'proposed', enrichment: null },         // no enrichment → name from domain
];
const providers = providersFrom(rows);
ok(!providers.some((p) => p.domain === 'gmail.com'), 'a consumer provider is NOT a provider (excluded)');
ok(providers[0].domain === 'qonto.com' && providers[0].functionInLife === 'your business bank', 'a provider with a function-in-life sorts first + carries its role', JSON.stringify(providers[0]));
ok(providers[0].name === 'Qonto SAS' && providers[0].confirmed, 'the legal name is the display name; confirmed status carried');
ok(providers.some((p) => p.domain === 'acme-logistics.com' && p.name === 'Acme-logistics'), 'an un-enriched org still lists, named from its domain');

// ── enrichCompanies — bounded, cached, consumer-skipped ──
void (async () => {
  console.log('\n# enrichCompanies — enrich org domains once');
  const saved = new Map<string, CompanyEnrichment>();
  const store: EnrichmentStore = {
    domainsNeedingEnrichment: async (domains) => domains, // all need it
    setEnrichment: async (d, e) => { saved.set(d, e); },
  };
  const enricher = new FakeCompanyEnricher({
    'qonto.com': { legalName: 'Qonto SAS', functionInLife: 'your business bank' },
    'acme.com': {}, // empty → not stored
  });
  const n = await enrichCompanies({
    store, enricher,
    candidates: [
      { domain: 'qonto.com', type: 'bank' },
      { domain: 'gmail.com', type: 'consumer' }, // skipped (consumer)
      { domain: 'acme.com', type: 'unknown' },   // enricher returns empty → not stored
      { domain: 'lawfirm.fr', type: 'legal' },   // enricher has no entry → null → not stored
    ],
  });
  ok(n === 1 && saved.has('qonto.com') && !saved.has('gmail.com'), 'enriches the org with a real result; consumer skipped', `n=${n} keys=${[...saved.keys()].join(',')}`);
  ok(!saved.has('acme.com'), 'an empty enrichment is not stored (no junk rows)');

  // no enricher → graceful no-op
  const n2 = await enrichCompanies({ store, enricher: null, candidates: [{ domain: 'qonto.com', type: 'bank' }] });
  ok(n2 === 0, 'no model key → graceful no-op (0 enriched)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
