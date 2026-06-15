// 🟢 DOMAIN LAYER — P3/D company identity + function-in-your-life. Beyond the coarse domain TYPE (bank /
// legal / saas…), this is who an org REALLY is and what they are TO the owner: "Qonto · your business bank",
// "Maître Dupont · your lawyer", "URSSAF · the French social-security authority". `functionInLife` is the
// SOTA, owner-oriented role (free text, any language — never a rigid enum); the rest is public-knowledge
// company identity. Typed once per domain by the model, then cached + reused. Pure schema; no I/O.

import { z } from 'zod';

export const CompanyEnrichmentSchema = z.object({
  legalName: z.string().nullable().optional(),     // "Qonto SAS"
  industry: z.string().nullable().optional(),      // "business banking / payments"
  country: z.string().nullable().optional(),       // ISO-ish or plain ("France", "MU")
  functionInLife: z.string().nullable().optional(),// what they are TO the owner — "your business bank"
});
export type CompanyEnrichment = z.infer<typeof CompanyEnrichmentSchema>;

/** The JSON Schema the enricher's forced tool is constrained to (lock-step with the zod schema). */
export const COMPANY_ENRICHMENT_TOOL_SCHEMA = {
  type: 'object',
  properties: {
    legalName: { type: ['string', 'null'], description: 'The legal/company name, if known.' },
    industry: { type: ['string', 'null'], description: 'What they do / their industry.' },
    country: { type: ['string', 'null'], description: 'Country, if known.' },
    functionInLife: { type: ['string', 'null'], description: 'What they are TO the owner, in the owner\'s words: "your business bank", "your lawyer", "the tax authority", "your insurer". Null if unsure.' },
  },
  required: [],
} as const;

/** Is this enrichment worth keeping/showing? (at least one real field). */
export function hasEnrichment(e: CompanyEnrichment | null | undefined): boolean {
  return !!e && !!(e.legalName || e.industry || e.functionInLife || e.country);
}
