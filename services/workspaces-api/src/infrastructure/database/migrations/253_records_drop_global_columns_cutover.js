// @migration-incompatible: RECORDS-NOTION-GRADE §2.4 — DROPs the dead legacy GLOBAL f_<field> generated columns after the repo moved to per-type promoted_field JSONB expressions (mig 250). Pre-production, the values always lived in `fields` (f_* was only a generated projection); intentional clean cut, ships with the matching repo code — no old reader of f_*. Maintenance-window deploy.
// 🟡 INFRASTRUCTURE LAYER — Records Plane: the clean cut to per-type expression promotion (RECORDS-NOTION-GRADE-SPEC §2.4).
//
// Completes migration 250. Now that the repository reads the per-type `workspace.promoted_field` catalog and
// emits sargable JSONB expressions ((fields->>'k')::type), the legacy GLOBAL `f_<field>` generated columns are
// dead. Pre-production (no data to preserve — the values always lived in `fields`; f_* was only a generated
// projection), so this DELETES them outright, drops the legacy 2-arg promote function, and RE-SEEDS the system
// types' hot fields as per-type partial expression indexes via the new 3-arg path.
//
// Ordering: runs after 250 (which created the catalog + the 3-arg overload) and after 251 (which still calls
// the 2-arg fn) — so the 2-arg fn exists when 251 runs and is dropped only here. Idempotent.

exports.up = async function (pool) {
  // 1. Drop every legacy global f_* generated column. Dropping the column drops its dependent index with it.
  //    No data loss — the source values live in `fields`; f_* was a generated projection.
  await pool.query(`
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN SELECT column_name FROM information_schema.columns
               WHERE table_schema = 'workspace' AND table_name = 'record' AND column_name LIKE 'f\\_%'
      LOOP
        EXECUTE format('ALTER TABLE workspace.record DROP COLUMN IF EXISTS %I', c.column_name);
      END LOOP;
    END $$;
  `);

  // 2. Drop the legacy 2-arg promote function (the global-column builder). The 3-arg per-type overload
  //    (migration 250) is now the ONLY promotion path.
  await pool.query(`DROP FUNCTION IF EXISTS workspace.promote_record_field(text, text);`);

  // 3. Re-seed the system types' hot fields as per-type partial expression indexes (mirrors the
  //    sortable/filterable flags in fieldSchema.ts CONTACT/DEAL — the only system types with promoted
  //    fields; every other system type is un-promoted by design). New installs get the same promotions via
  //    DefineObjectTypeUseCase's auto-promote; this covers workspaces seeded before the cutover.
  await pool.query(`
    SELECT workspace.promote_record_field('contact', 'name', 'text');
    SELECT workspace.promote_record_field('contact', 'email', 'text');
    SELECT workspace.promote_record_field('contact', 'tier', 'text');
    SELECT workspace.promote_record_field('contact', 'lifetime_value', 'numeric');
    SELECT workspace.promote_record_field('deal', 'title', 'text');
    SELECT workspace.promote_record_field('deal', 'stage', 'text');
    SELECT workspace.promote_record_field('deal', 'amount', 'numeric');
    SELECT workspace.promote_record_field('deal', 'close_date', 'date');
  `);
};

exports.down = async function (pool) {
  // Irreversible-by-design (pre-prod clean cut): we don't rebuild the global f_* columns. Drop the per-type
  // indexes we seeded so a re-up is clean.
  await pool.query(`
    SELECT workspace.unpromote_record_field('contact', 'name');
    SELECT workspace.unpromote_record_field('contact', 'email');
    SELECT workspace.unpromote_record_field('contact', 'tier');
    SELECT workspace.unpromote_record_field('contact', 'lifetime_value');
    SELECT workspace.unpromote_record_field('deal', 'title');
    SELECT workspace.unpromote_record_field('deal', 'stage');
    SELECT workspace.unpromote_record_field('deal', 'amount');
    SELECT workspace.unpromote_record_field('deal', 'close_date');
  `);
};
