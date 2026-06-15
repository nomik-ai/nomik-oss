// 🟠 INFRASTRUCTURE LAYER — the per-domain typed-verdict cache (mig 238), under FORCE-RLS. One row per
// (workspace, domain): the learned type that supersedes the static word dictionaries. getMany is the cache
// read the resolver does once per sweep; upsert seeds it; setStatus is the owner's confirm/dismiss.

import type { Database } from '@nomik/platform';
import type { Logger } from 'winston';
import type { DomainTypeStore, StoredVerdict } from '../application/ResolveDomainType';
import type { EnrichmentStore, ProviderRow } from '../application/EnrichCompanies';
import type { DomainType, DomainVerdict } from '../domain/domainType';
import type { CompanyEnrichment } from '../domain/companyEnrichment';

interface Row { domain: string; type: DomainType; confidence: string | number; source: string; status: 'proposed' | 'confirmed' | 'dismissed'; }

export class PostgresDomainTypeStore implements DomainTypeStore, EnrichmentStore {
  constructor(private readonly db: Database, private readonly logger?: Logger) {}

  async getMany(domains: string[]): Promise<Map<string, StoredVerdict>> {
    const out = new Map<string, StoredVerdict>();
    if (!domains.length) return out;
    const r = await this.db.query<Row>(
      `SELECT domain, type, confidence, source, status FROM workspace.context_domain_type
        WHERE domain = ANY($1::text[]) AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [domains.map((d) => d.toLowerCase())],
    );
    for (const row of r.rows) out.set(row.domain, { type: row.type, confidence: Number(row.confidence), source: row.source, status: row.status });
    return out;
  }

  async upsert(domain: string, v: DomainVerdict): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_domain_type (workspace_id, domain, type, confidence, source, status)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, $2, $3, $4, 'proposed')
       ON CONFLICT (workspace_id, domain) DO UPDATE
         SET type = EXCLUDED.type, confidence = EXCLUDED.confidence, source = EXCLUDED.source, updated_at = now()
         WHERE workspace.context_domain_type.status = 'proposed'`, // never overwrite a CONFIRMED/dismissed verdict
      [domain.toLowerCase(), v.type, v.confidence, v.source],
    );
  }

  // ── D — company enrichment (mig 242 `enrichment` column) ───────────────────────────────────────────
  /** Of these org domains, which are TYPED (a row exists) but not yet enriched — the enrichment work list. */
  async domainsNeedingEnrichment(domains: string[]): Promise<string[]> {
    if (!domains.length) return [];
    const r = await this.db.query<{ domain: string }>(
      `SELECT domain FROM workspace.context_domain_type
        WHERE domain = ANY($1::text[]) AND enrichment IS NULL
          AND workspace_id = current_setting('app.current_workspace', true)::uuid`,
      [domains.map((d) => d.toLowerCase())],
    );
    const typed = new Set(r.rows.map((x) => x.domain));
    // a domain with NO row at all also needs enrichment (it'll be upserted with the verdict during typing)
    const have = await this.getMany(domains);
    return domains.map((d) => d.toLowerCase()).filter((d) => typed.has(d) || !have.has(d));
  }

  async setEnrichment(domain: string, e: CompanyEnrichment): Promise<void> {
    await this.db.query(
      `INSERT INTO workspace.context_domain_type (workspace_id, domain, type, confidence, source, status, enrichment)
       VALUES (current_setting('app.current_workspace', true)::uuid, $1, 'unknown', 0, 'model', 'proposed', $2::jsonb)
       ON CONFLICT (workspace_id, domain) DO UPDATE SET enrichment = EXCLUDED.enrichment, updated_at = now()`,
      [domain.toLowerCase(), JSON.stringify(e)],
    );
  }

  /** The Providers view source — every typed/enriched org domain (consumer excluded by the assembler). */
  async listProviders(): Promise<ProviderRow[]> {
    const r = await this.db.query<{ domain: string; type: DomainType; status: string; enrichment: CompanyEnrichment | null }>(
      `SELECT domain, type, status, enrichment FROM workspace.context_domain_type
        WHERE workspace_id = current_setting('app.current_workspace', true)::uuid
        ORDER BY domain`,
    );
    return r.rows.map((row) => ({ domain: row.domain, type: row.type, status: row.status, enrichment: row.enrichment ?? null }));
  }

  /** The owner's judgment — proposed → confirmed (the learned lexicon) or dismissed. RLS-fenced. */
  async setStatus(domain: string, status: 'confirmed' | 'dismissed'): Promise<{ updated: boolean }> {
    const r = await this.db.query<{ domain: string }>(
      `UPDATE workspace.context_domain_type SET status = $2, updated_at = now()
        WHERE domain = $1 AND status = 'proposed'
          AND workspace_id = current_setting('app.current_workspace', true)::uuid RETURNING domain`,
      [domain.toLowerCase(), status],
    );
    return { updated: r.rows.length > 0 };
  }
}
