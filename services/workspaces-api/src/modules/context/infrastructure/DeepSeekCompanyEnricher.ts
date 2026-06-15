// 🟡 INFRASTRUCTURE — P3/D the DeepSeek company enricher. Asks "who is this org, and what are they to the
// owner?" once per domain (cached). Uses the model's public knowledge + the coarse type + sample subjects.
// Forced tool-use + zod; conservative (null fields when unsure — never invent). No key → null (graceful).

import type { Logger } from 'winston';
import { CompanyEnrichmentSchema, COMPANY_ENRICHMENT_TOOL_SCHEMA, type CompanyEnrichment } from '../domain/companyEnrichment';
import type { CompanyEnricher } from '../application/EnrichCompanies';
import { deepseekToolCall, deepseekConfigFromEnv, type DeepSeekConfig } from './deepseek';

const SYSTEM = `You identify the organization behind an email DOMAIN, in ANY language. Given the domain, its coarse type, and sample subjects, return: legalName (the company name), industry (what they do), country, and — most important — functionInLife: what this org is TO the mailbox owner, in the owner's words ("your business bank", "your lawyer", "your landlord's agency", "the tax authority", "your telecom", "your insurer"). Use your public knowledge of well-known companies; otherwise infer conservatively from the domain + subjects. Use null for any field you are not reasonably sure of — never invent a legal name or country. Answer ONLY by calling record_company.`;

export class DeepSeekCompanyEnricher implements CompanyEnricher {
  constructor(private readonly cfg: DeepSeekConfig, private readonly logger?: Logger) {}

  static fromEnv(logger?: Logger): DeepSeekCompanyEnricher | null {
    const cfg = deepseekConfigFromEnv(384); // a few short fields
    return cfg ? new DeepSeekCompanyEnricher(cfg, logger) : null;
  }

  async enrich(input: { domain: string; type: string; samples: string[] }): Promise<CompanyEnrichment | null> {
    const user = `Domain: ${input.domain}\nCoarse type: ${input.type}\nSample subjects:\n${input.samples.slice(0, 6).map((s) => '- ' + s).join('\n') || '(none)'}`;
    try {
      return CompanyEnrichmentSchema.parse(await deepseekToolCall(this.cfg, { system: SYSTEM, toolName: 'record_company', toolSchema: COMPANY_ENRICHMENT_TOOL_SCHEMA, userContent: user }));
    } catch (e) {
      this.logger?.warn?.('context.company_enricher.failed', { domain: input.domain, error: (e as Error)?.message });
      return null;
    }
  }
}
