// @migration-incompatible: historical — landed pre-P5.4 gate; SET NOT NULL on auth_mode was safe given prior code always populated it.
// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-PLATFORM extensions to WS4 Phase 1.
//
// Extends workspace.connector_binding (migration 080) to host LLM-kind bindings
// alongside the existing Stripe/Slack/GitHub OAuth bindings.
//
// What this migration does:
//   1. Adds auth_mode, tier_detected, last_validated_at, last_used_at columns.
//      Backfills auth_mode='oauth' for every existing row (the WS4 Phase 1
//      bindings are all OAuth). NOT NULL once backfilled.
//   2. Widens the `kind` CHECK from (stripe|slack|github) to also include
//      anthropic|openai|google. The constraint is auto-named by Postgres on
//      inline CHECKs; we find it by introspection to avoid name brittleness.
//   3. Drops the (workspace_id, kind) WHERE active unique partial index and
//      replaces it with (workspace_id, kind, auth_mode) WHERE active. LLM
//      kinds need this widening because one workspace can hold OpenAI in
//      both api_key + subscription modes simultaneously (api_key is the
//      always-on default; subscription is a layered opt-in per D52).
//
// Per WS-CONNECTORS-PLATFORM §4 + WS-CONNECTORS-LLM §4. Honors D50 (no
// SUPERUSER in app role): all DDL runs at migration time as the migration
// runner; runtime queries continue under the least-privilege app role.

exports.up = async function (pool) {
  return pool.query(`
    -- (1) Additive columns
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS auth_mode TEXT,
      ADD COLUMN IF NOT EXISTS tier_detected TEXT,
      ADD COLUMN IF NOT EXISTS last_validated_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;

    -- Backfill: every existing WS4 Phase 1 row is OAuth (Stripe/Slack/GitHub).
    UPDATE workspace.connector_binding SET auth_mode = 'oauth' WHERE auth_mode IS NULL;

    -- Tighten: auth_mode is required for every row going forward.
    ALTER TABLE workspace.connector_binding ALTER COLUMN auth_mode SET NOT NULL;

    -- (2) Extend the kind CHECK to include LLM kinds. The inline CHECK from
    -- migration 080 is auto-named by Postgres — find it by introspection so
    -- we're robust to PG version differences in constraint naming.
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
      CHECK (kind IN ('stripe','slack','github','anthropic','openai','google'));

    -- (3) Widen the unique partial index: (workspace_id, kind, auth_mode)
    -- WHERE status='active'. LLM kinds support multiple modes per kind
    -- (OpenAI api_key + subscription). The old (workspace_id, kind) shape
    -- would forbid that.
    DROP INDEX IF EXISTS workspace.uniq_connector_binding_active;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_connector_binding_active
      ON workspace.connector_binding (workspace_id, kind, auth_mode) WHERE status = 'active';
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    -- Restore the narrower unique index shape (data permitting).
    DROP INDEX IF EXISTS workspace.uniq_connector_binding_active;
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_connector_binding_active
      ON workspace.connector_binding (workspace_id, kind) WHERE status = 'active';

    -- Restore the narrower kind CHECK.
    ALTER TABLE workspace.connector_binding DROP CONSTRAINT IF EXISTS connector_binding_kind_check;
    ALTER TABLE workspace.connector_binding
      ADD CONSTRAINT connector_binding_kind_check
      CHECK (kind IN ('stripe','slack','github'));

    -- Drop the additive columns. (auth_mode last — it's the only NOT NULL.)
    ALTER TABLE workspace.connector_binding
      DROP COLUMN IF EXISTS last_used_at,
      DROP COLUMN IF EXISTS last_validated_at,
      DROP COLUMN IF EXISTS tier_detected,
      DROP COLUMN IF EXISTS auth_mode;
  `);
};
