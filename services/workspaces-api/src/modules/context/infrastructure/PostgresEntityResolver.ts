// 🟠 INFRASTRUCTURE LAYER — resolve a comprehension's counterpart / named entities to existing graph
// records (person|organization), under the request's FORCE-RLS GUC. The single SQL implementation behind
// the EntityResolver port — shared by the needs-you/live path and the first-run sweep so they can't drift.

import type { Database } from '@nomik/platform';
import type { EntityResolver } from '../application/ComprehendMailbox';

export function postgresEntityResolver(db: Database): EntityResolver {
  return {
    async byEmail(email: string): Promise<string | null> {
      // Match the records-plane schema: a person stores `primary_email`, an organization stores `domain`
      // (neither stores a bare `email` — that field doesn't exist, so the old query always returned null,
      // silently starving comprehension of its counterpart). Prefer an exact person match, else the org
      // that owns the address's domain.
      const domain = email.includes('@') ? email.split('@')[1] : '';
      const r = await db.query<{ id: string }>(
        `SELECT id FROM workspace.record
           WHERE object_type IN ('person','organization')
             AND (lower(fields->>'primary_email') = lower($1) OR (lower(fields->>'domain') = lower($2) AND $2 <> ''))
           ORDER BY (lower(fields->>'primary_email') = lower($1)) DESC, updated_at DESC
           LIMIT 1`, [email, domain]);
      return r.rows[0]?.id ?? null;
    },
    async byNameOrDomain(token: string): Promise<string | null> {
      const r = await db.query<{ id: string }>(
        `SELECT id FROM workspace.record WHERE object_type IN ('person','organization')
           AND (lower(fields->>'name') = lower($1) OR lower(fields->>'domain') = lower($1))
           ORDER BY updated_at DESC LIMIT 1`, [token]);
      return r.rows[0]?.id ?? null;
    },
  };
}
