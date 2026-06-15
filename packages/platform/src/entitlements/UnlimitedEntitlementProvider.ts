// Seam A — the OSS default. Every workspace is unlimited; no billing schema, no SQL.
//
// resolveTier returns tier 'unlimited' with no overrides. getEffectiveQuota then
// finds no TIERS['unlimited'] entry and returns undefined for every dimension, and
// requireQuota short-circuits `if (typeof ceiling !== 'number') return next()`. So a
// self-hosted (OSS) deploy has no quota ceilings and needs no billing.subscription table.

import type { Database } from '../db/Database';
import type { EntitlementProvider, ResolvedEntitlement } from './EntitlementProvider';

export class UnlimitedEntitlementProvider implements EntitlementProvider {
  async resolveTier(_db: Database, _workspaceId: string): Promise<ResolvedEntitlement> {
    return { tier: 'unlimited', overrides: {} };
  }
}
