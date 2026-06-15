// 🟢 DOMAIN LAYER — apply the owner's relation-role CORRECTIONS over the structural derivation.
//
// `deriveRelationRole` (SenderGraph) proposes what a sender is to you from signals. When the owner
// disagrees they set a durable per-email verdict (mig 244, context_relation_override). This is the one
// place that folds that verdict in: applied to the senders right after buildSenderGraph in every path
// that STEERS the system — the persisted relation_role edge the agent projects from, and the needs-you
// value-weighting (salienceFromSenders reads relationRole). Pure: the map is data passed in, no I/O.

import type { RelationRole, SenderProfile } from './sweep';

const VALID = new Set<RelationRole>(['personal', 'customer', 'vendor', 'contact', 'bulk']);

/** Build the email→role lookup from the repo rows; drops any role outside the union (defensive). */
export function relationOverrideMap(rows: readonly { email: string; relationRole: string }[]): Map<string, RelationRole> {
  const m = new Map<string, RelationRole>();
  for (const r of rows) {
    const role = r.relationRole as RelationRole;
    if (VALID.has(role)) m.set((r.email || '').toLowerCase(), role);
  }
  return m;
}

/** Override each sender's structural relationRole with the owner's verdict where one exists. Mutates in
 *  place (the senders are freshly built and owned by the caller) and returns them. No-op on an empty map. */
export function applyRelationOverrides(senders: SenderProfile[], overrides: ReadonlyMap<string, RelationRole>): SenderProfile[] {
  if (!overrides.size) return senders;
  for (const s of senders) {
    const role = overrides.get((s.email || '').toLowerCase());
    if (role) s.relationRole = role;
  }
  return senders;
}
