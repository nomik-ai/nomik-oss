// 🟡 INFRASTRUCTURE LAYER - LOCALIZATION-CURRENCY-DATE.md / D-LOC-3: personal locale
// preference on principals.
//
// The viewer's locale + timezone + default working currency (LocalePrefs). Format-only:
// it shapes how numbers/dates render for this human and pre-fills the currency on records
// they create — it never converts a stored amount. Personal-only (D-LOC-3): there is NO
// per-workspace override, so — unlike context_default (migration 004) — this column is
// NOT copied into workspace.workspace_members. A human's locale follows the human.
//
// Human-only floor (mirrors context_default_human_only): agents have no locale — their
// output is machine-shaped, not viewer-formatted. NULL means "no explicit preference"
// (the client falls back to browser-detected locale/timezone/currency).
//
// Additive + idempotent.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      ADD COLUMN IF NOT EXISTS locale_prefs JSONB;

    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS locale_prefs_human_only;
    ALTER TABLE identity.principals
      ADD CONSTRAINT locale_prefs_human_only
        CHECK (locale_prefs IS NULL OR type = 'human');
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE identity.principals
      DROP CONSTRAINT IF EXISTS locale_prefs_human_only;
    ALTER TABLE identity.principals
      DROP COLUMN IF EXISTS locale_prefs;
  `);
};
