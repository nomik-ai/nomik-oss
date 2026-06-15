// CRM module schema (next-UX P6) — the ONLY module-specific records contract left: the `contact`
// object_type's field definitions + the define-type payload its one-click "Enable CRM" setup posts. The
// table, cell formatter, forms, sort, timeline are all the SHARED RecordsSurface / @/shared/records-view —
// see docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md. No React, no I/O — unit-tested in crmView.test.ts.
import type { FieldDef } from '@/shared/records-view/types'

// The contact model. name/email/tier/lifetime_value are promoted (sortable|filterable) → they ride the
// list path: name is the identity column, email the filter/search axis (a Gmail import lands name+email).
// phone is document-only → shown in the detail/create form. MUST mirror the backend CONTACT
// (services/workspaces-api/.../records/domain/fieldSchema.ts) so module-install + FE "Enable CRM" agree.
export const CONTACT_FIELDS: readonly FieldDef[] = [
  { key: 'name', type: 'text', label: 'Name', required: true, maxLength: 200, sortable: true },
  { key: 'email', type: 'email', label: 'Email', filterable: true },
  { key: 'phone', type: 'phone', label: 'Phone' },
  { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
  { key: 'lifetime_value', type: 'currency', label: 'Lifetime value', sortable: true },
  // §3.2-3.3 — the contact's deals (reverse relation) + live rollups (pipeline sum + count). Resolved on
  // read from record_link; mirrors the backend CONTACT. Never hand-summed.
  { key: 'deals', type: 'relation', label: 'Deals', relation: { kind: 'deal_contact', targetType: 'deal', direction: 'in' } },
  { key: 'pipeline_value', type: 'rollup', label: 'Pipeline value', rollup: { via: 'deals', field: 'amount', fn: 'sum', where: { field: 'stage', op: 'not_in', value: ['won', 'lost'] } }, display: 'currency' },
  { key: 'deal_count', type: 'rollup', label: 'Deals', rollup: { via: 'deals', field: 'amount', fn: 'count' }, display: 'number' },
  { key: 'notes', type: 'rich_text', label: 'Notes' }, // §3.6 markdown body
]

// The minimal payload to register the contact type through the public define-type endpoint.
export function contactTypeDefinition() {
  return { key: 'contact', label: 'Contact', fields: CONTACT_FIELDS }
}
