// 🟡 INFRASTRUCTURE LAYER — CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX).
//
// Resolve a batch of identity.principals UUIDs → human-readable display names for the connector
// decision-ledger + approval surfaces, via the SECURITY DEFINER `identity.principal_display(uuid[])`
// projection (migration 184) — which exposes ONLY {id, display_name, type}, nothing else, so the app
// role (NOBYPASSRLS post-D50) can render "Alice Martin" without read access to identity.principals.
//
// Batch-by-design: a ledger page resolves all the acting/bound principals in one round-trip, not
// per-row. Degrades gracefully — if the projection fn isn't migrated yet (phased rollout), the lookup
// returns an empty map and callers fall back to the raw id, exactly like withSuperuserClient → null.

import type { Database } from '@nomik/platform';
import type { PrincipalDisplay, PrincipalDisplayRepository } from '../../domain/repositories/PrincipalDisplayRepository';

export type { PrincipalDisplay, PrincipalDisplayRepository } from '../../domain/repositories/PrincipalDisplayRepository';

export class PostgresPrincipalDisplayRepository implements PrincipalDisplayRepository {
  constructor(private readonly db: Database) {}

  /** Resolve `ids` → { id → {displayName, kind} }. Unknown/erased ids are simply absent from the map
   *  (caller falls back to the raw id). Never throws on a missing projection fn — returns empty. */
  async resolve(ids: string[]): Promise<Map<string, PrincipalDisplay>> {
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return new Map();
    try {
      const r = await this.db.query<{ id: string; display_name: string | null; kind: string }>(
        `SELECT id, display_name, kind FROM identity.principal_display($1::uuid[])`,
        [unique],
      );
      return new Map(r.rows.map((row) => [row.id, { displayName: row.display_name, kind: row.kind }]));
    } catch {
      // Projection fn not yet migrated (or transient) — degrade to no names; the ledger renders ids.
      return new Map();
    }
  }
}
