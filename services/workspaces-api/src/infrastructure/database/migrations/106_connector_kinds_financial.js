// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-NEXT-SESSION-HANDOFF §6A.
//
// Extends the `kind` CHECK constraint on workspace.connector_binding to admit
// the 10 new financial connectors:
//   - EU banking (3): qonto, revolut, wise
//   - US biz banking + corp cards (3): mercury, brex, ramp
//   - Bank-account aggregation + open banking (2): plaid, gocardless
//   - Merchant-of-record SaaS billing (2): lemon_squeezy, paddle
//
// No table changes. No new columns. No backfill — greenfield catalog
// extension. The widened-unique index from migration 101 (workspace_id, kind,
// auth_mode) still applies verbatim.
//
// The constraint is replaced via the same introspection-by-pattern technique
// migration 105 used — Postgres auto-names inline CHECKs differently across
// versions, so we find the existing constraint by predicate match rather than
// by hardcoded name.

exports.up = async function (pool) {
  return pool.query(`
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
        'whatsapp','twilio','vapi',
        'qonto','revolut','wise',
        'mercury','brex','ramp',
        'plaid','gocardless',
        'lemon_squeezy','paddle'
      ));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Revert to the migration-105 set. Down only succeeds when no rows hold
    -- a financial kind; otherwise the runner surfaces the CHECK violation.
    ALTER TABLE workspace.connector_binding DROP CONSTRAINT IF EXISTS connector_binding_kind_check;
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
