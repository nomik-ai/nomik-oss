// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-MARKETPLACE (§8 schema delta).
//
// Extends the `kind` CHECK constraint on workspace.connector_binding to admit
// the 11 new marketplace connectors:
//   - CRM/productivity/dev-tools/support (8): hubspot, notion, linear,
//     google_workspace, salesforce, jira, intercom, zendesk
//   - Omnichannel messaging/voice (3): whatsapp, twilio, vapi
//
// No table changes. No new columns. No backfill — there are no existing rows
// of these kinds (greenfield catalog extension). The widened-unique index from
// migration 101 (workspace_id, kind, auth_mode) still applies verbatim.
//
// The constraint is replaced via the same introspection-by-pattern technique
// migration 101 used — Postgres auto-names inline CHECKs differently across
// versions, so we find the existing constraint by predicate match rather than
// by hardcoded name.
//
// Per docs/specs/WS-CONNECTORS-MARKETPLACE.md §8.

exports.up = async function (pool) {
  return pool.query(`
    -- Drop any existing kind CHECK constraint on the table (auto-named by PG
    -- on inline CHECKs; we match by predicate text so this is idempotent
    -- across schemas that have already been through migrations 080/101).
    DO $kind_check$
    DECLARE
      ck_name TEXT;
    BEGIN
      FOR ck_name IN
        SELECT con.conname
          FROM pg_constraint con
          JOIN pg_class cls ON cls.oid = con.conrelid
          JOIN pg_namespace ns ON ns.oid = cls.relnamespace
         WHERE ns.nspname = 'workspace'
           AND cls.relname = 'connector_binding'
           AND con.contype = 'c'
           AND pg_get_constraintdef(con.oid) ILIKE '%kind%'
      LOOP
        EXECUTE format('ALTER TABLE workspace.connector_binding DROP CONSTRAINT %I', ck_name);
      END LOOP;
    END
    $kind_check$;

    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN (
        'stripe','slack','github',
        'anthropic','openai','google',
        'hubspot','notion','linear','google_workspace',
        'salesforce','jira','intercom','zendesk',
        'whatsapp','twilio','vapi'
      ));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Revert to the migration-101 narrower set. Down only succeeds when no
    -- existing rows hold one of the new marketplace kinds — if they do, the
    -- migration runner surfaces the CHECK violation (correct: down should
    -- refuse to corrupt data).
    ALTER TABLE workspace.connector_binding DROP CONSTRAINT IF EXISTS connector_binding_kind_check;
    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN ('stripe','slack','github','anthropic','openai','google'));
  `);
};
