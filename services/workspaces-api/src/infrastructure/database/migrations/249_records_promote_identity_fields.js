// 🟡 INFRASTRUCTURE LAYER — promote the records-plane IDENTITY fields (RECORDS-PLANE-SPEC §5.1).
//
// A record's identity column — `name` (contact/person/organization), `email` (contact), `title` (deal) —
// must be sortable/filterable, not just stored. They were registered un-promoted, so the list path (which
// projects PROMOTED columns only, §5.5 TOAST discipline) returned them as nothing: a Gmail-imported
// contact list showed 27 rows with every cell blank because only `tier`/`lifetime_value` were promoted and
// imports don't set those. Promoting `name`/`email`/`title` gives them generated columns + composite
// indexes, so the table can sort by name, filter by email, and surface the identity in every view.
//
// `workspace.promote_record_field` (migration 197) is idempotent — ADD COLUMN IF NOT EXISTS + CREATE INDEX
// IF NOT EXISTS. STORED generated columns COMPUTE for every existing row when the column is added, so the
// 27 already-imported contacts (and any existing deals) backfill automatically — no data migration. The
// columns are GLOBAL on `workspace.record` (one `f_name` shared by every type with a `name` field, exactly
// like the existing `f_tier`), so this is a single schema change, not per-type. New workspaces get the same
// promotion at module-install time via DefineObjectTypeUseCase's D7 auto-promotion (the schema flags now
// mark these sortable/filterable); this migration covers workspaces provisioned before the flags landed.

exports.up = async function (pool) {
  return pool.query(`
    SELECT workspace.promote_record_field('name', 'text');   -- contact/person/organization identity
    SELECT workspace.promote_record_field('email', 'text');  -- contact email (filter/search axis)
    SELECT workspace.promote_record_field('title', 'text');  -- deal identity
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_record_f_title;
    DROP INDEX IF EXISTS workspace.idx_record_f_email;
    DROP INDEX IF EXISTS workspace.idx_record_f_name;
    ALTER TABLE workspace.record DROP COLUMN IF EXISTS f_title;
    ALTER TABLE workspace.record DROP COLUMN IF EXISTS f_email;
    ALTER TABLE workspace.record DROP COLUMN IF EXISTS f_name;
  `);
};
