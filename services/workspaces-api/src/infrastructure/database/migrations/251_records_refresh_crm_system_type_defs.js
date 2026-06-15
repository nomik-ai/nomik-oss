// 🟡 INFRASTRUCTURE LAYER — heal existing workspaces' CRM system-type definitions (records identity fix).
//
// Migration 249 added the global f_name/f_email/f_title generated columns, so the LIST API now projects
// name+email. But the FE builds its table COLUMNS from each workspace's stored `object_type.fields` (the
// semantic FieldDef[] — promotion flags + labels), not from the global columns. Workspaces provisioned
// before this fix stored the old `contact`/`deal` defs: `email` un-promoted (→ no Email column) and no
// `label`s (→ raw-key headers like "name"/"tier"). This migration refreshes the SYSTEM contact/deal rows
// to the canonical, labelled, correctly-promoted definition so existing workspaces match freshly-installed
// ones (SuiteController now provisions this same shape via DefineObjectTypeUseCase).
//
// Scope guard: `system = true` only — never a user's own type. The `fields` JSON below MIRRORS
// services/workspaces-api/src/modules/records/domain/fieldSchema.ts CONTACT/DEAL (the canonical source); a
// one-time data snapshot. `field_schema` (the JSON Schema the DB validation trigger uses) is NOT touched —
// labels + sortable/filterable are app-layer metadata, absent from the schema, so the keys/types/required
// set is unchanged and stays valid. Idempotent: re-running sets the same JSON; promotion calls are no-ops.

const CONTACT_FIELDS = [
  { key: 'name', type: 'text', label: 'Name', required: true, maxLength: 200, sortable: true },
  { key: 'email', type: 'email', label: 'Email', filterable: true },
  { key: 'phone', type: 'phone', label: 'Phone' },
  { key: 'tier', type: 'single_select', label: 'Tier', options: ['free', 'pro', 'enterprise'], filterable: true },
  { key: 'lifetime_value', type: 'currency', label: 'Lifetime value', sortable: true },
];
const DEAL_FIELDS = [
  { key: 'title', type: 'text', label: 'Title', required: true, maxLength: 200, sortable: true },
  { key: 'stage', type: 'single_select', label: 'Stage', options: ['lead', 'qualified', 'proposal', 'negotiation', 'won', 'lost'], filterable: true },
  { key: 'amount', type: 'currency', label: 'Amount', sortable: true },
  { key: 'company', type: 'text', label: 'Company', maxLength: 200 },
  { key: 'contact', type: 'text', label: 'Contact', maxLength: 200 },
  { key: 'close_date', type: 'date', label: 'Close date', sortable: true },
];

exports.up = async function (pool) {
  // Re-assert the generated columns (idempotent; 249 created them — keep this migration self-sufficient).
  await pool.query(`
    SELECT workspace.promote_record_field('name', 'text');
    SELECT workspace.promote_record_field('email', 'text');
    SELECT workspace.promote_record_field('title', 'text');
  `);
  // Refresh the stored semantic defs for every workspace's SYSTEM contact/deal type (superuser → spans all
  // tenants; system-only so a custom type is never overwritten).
  await pool.query(
    `UPDATE workspace.object_type SET fields = $1::jsonb, updated_at = now() WHERE key = 'contact' AND system = true`,
    [JSON.stringify(CONTACT_FIELDS)],
  );
  await pool.query(
    `UPDATE workspace.object_type SET fields = $1::jsonb, updated_at = now() WHERE key = 'deal' AND system = true`,
    [JSON.stringify(DEAL_FIELDS)],
  );
};

// Irreversible-by-design: we don't snapshot the pre-heal (unlabelled) defs to restore — the canonical shape
// is the correct one. A no-op down keeps the migration runner happy without re-introducing the broken state.
exports.down = async function () {};
