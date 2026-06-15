// 🟡 INFRASTRUCTURE LAYER — Records Plane: per-type expression-index promotion (RECORDS-NOTION-GRADE-SPEC §2).
//
// THE FLEXIBILITY FIX. Legacy promotion (mig 197/234) added a GLOBAL `f_<field>` STORED generated column on the
// shared `workspace.record` table: one pg type per field-name PLATFORM-WIDE, capped by Postgres's ~1600-column
// ceiling, and the reason migrations like 249 had to hand-promote name/email/title with a DDL deploy. Here a
// field is promoted to a PER-TYPE PARTIAL EXPRESSION INDEX on the JSONB path instead:
//
//     CREATE INDEX ridx_<hash> ON workspace.record (((fields->>'amount')::numeric)) WHERE object_type = 'deal';
//
// Sargable for both WHERE and ORDER BY, ZERO physical columns, no global namespace, no cross-type conflict —
// each object_type indexes its own hot fields independently. So "make a field filterable" becomes a per-type,
// unlimited, runtime operation (a builder toggle / an agent tool / an operator click), never a schema migration.
// date/datetime route through the existing IMMUTABLE wrappers (mig 234); the value space is pinned by the
// field_schema floor (mig 196), so those casts are deterministic and index-safe.
//
// ── ADDITIVE + SAFE TO APPLY ALONGSIDE THE LEGACY MODEL ──────────────────────────────────────────────────
// This migration ONLY ADDS: the `promoted_field` catalog + a NEW 3-arg `promote_record_field(object_type,
// field, type)` overload + an `unpromote_record_field` companion. It does NOT drop the legacy global `f_*`
// columns or the 2-arg `promote_record_field(text,text)` — the repository still reads those until the Phase-0
// repository swap lands. The destructive clean cut (drop every `f_*`, drop the 2-arg fn, re-seed system types
// through the new path) is a FOLLOW-UP migration committed atomically with the repository rewrite
// (RECORDS-NOTION-GRADE-SPEC §2.4). Until then the two models coexist with no interference: the new function
// touches only its own index + catalog, the old one only its columns.

exports.up = async function (pool) {
  return pool.query(`
    -- The per-type promotion catalog: which (object_type, field) is promoted, to what pg type, on what index.
    -- GLOBAL (no workspace_id): a partial expression index on object_type='deal' covers EVERY workspace's deals
    -- — promotion is platform-wide by object_type string, exactly like the legacy global columns it replaces.
    -- The repository reads this (cached, TTL) to resolve (object_type, field) → pg type for filter/sort/project,
    -- instead of parsing pg_indexes.
    CREATE TABLE IF NOT EXISTS workspace.promoted_field (
      object_type  text        NOT NULL,
      field        text        NOT NULL,
      pg_type      text        NOT NULL,
      index_name   text        NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (object_type, field)
    );

    -- Per-type expression-index promotion. SECURITY DEFINER (the least-privilege app role can't run DDL).
    -- STRICT-validates both identifiers (object_type + field, same tight regex as the legacy fn) and the pg
    -- type (fixed allowlist). Idempotent (CREATE INDEX IF NOT EXISTS + catalog upsert). The index name is a
    -- deterministic md5-derived token so (object_type, field) pairs of any length stay within Postgres's
    -- 63-char identifier limit and never collide.
    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_object_type text, p_field text, p_type text)
      RETURNS void
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
    DECLARE
      ident_re text   := '^[a-z][a-z0-9_]{0,40}$';
      allowed  text[] := ARRAY['text','numeric','integer','boolean','timestamptz','date'];
      expr     text;
      idx      text;
    BEGIN
      IF p_object_type !~ ident_re THEN
        RAISE EXCEPTION 'invalid object_type % (must match %)', p_object_type, ident_re USING ERRCODE = 'check_violation';
      END IF;
      IF p_field !~ ident_re THEN
        RAISE EXCEPTION 'invalid field key % (must match %)', p_field, ident_re USING ERRCODE = 'check_violation';
      END IF;
      IF NOT (p_type = ANY(allowed)) THEN
        RAISE EXCEPTION 'unsupported promotion type % (allowed: %)', p_type, allowed USING ERRCODE = 'check_violation';
      END IF;

      -- Deterministic, collision-free, <=63-char index name from the (object_type, field) pair.
      idx := 'ridx_' || substr(md5(p_object_type || ':' || p_field), 1, 24);

      -- The generation expression — the IDENTICAL string the repository builds for its WHERE/ORDER BY (one
      -- source of truth, so the planner matches query to index). date/datetime via the IMMUTABLE wrappers
      -- (mig 234); the rest cast inline (already immutable). %L quotes the JSON key literal; p_field is
      -- regex-checked above so it carries no SQL metacharacters.
      IF p_type = 'date' THEN
        expr := format('workspace.jsonb_iso_to_date(fields->>%L)', p_field);
      ELSIF p_type = 'timestamptz' THEN
        expr := format('workspace.jsonb_iso_to_timestamptz(fields->>%L)', p_field);
      ELSE
        expr := format('((fields->>%L)::%s)', p_field, p_type);
      END IF;

      -- Partial expression index scoped to this object_type. The list path sends object_type as a value the
      -- planner binds (node-postgres unnamed statements plan with the bind value → custom plan → the partial
      -- index is eligible); per-tenant selectivity rides the RLS workspace_id predicate + idx_record_ws_type.
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (%s) WHERE object_type = %L',
        idx, expr, p_object_type
      );

      INSERT INTO workspace.promoted_field (object_type, field, pg_type, index_name)
      VALUES (p_object_type, p_field, p_type, idx)
      ON CONFLICT (object_type, field)
        DO UPDATE SET pg_type = EXCLUDED.pg_type, index_name = EXCLUDED.index_name;
    END;
    $$;

    -- Companion: un-promote (drop the index + catalog row) — the field-evolution delete/retype path
    -- (RECORDS-NOTION-GRADE-SPEC §3.7). Idempotent: a no-op when the field was never promoted.
    CREATE OR REPLACE FUNCTION workspace.unpromote_record_field(p_object_type text, p_field text)
      RETURNS void
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
    DECLARE
      idx text;
    BEGIN
      SELECT index_name INTO idx FROM workspace.promoted_field
        WHERE object_type = p_object_type AND field = p_field;
      IF idx IS NOT NULL THEN
        EXECUTE format('DROP INDEX IF EXISTS workspace.%I', idx);
        DELETE FROM workspace.promoted_field WHERE object_type = p_object_type AND field = p_field;
      END IF;
    END;
    $$;
  `);
};

exports.down = async function (pool) {
  // Drop ONLY the new machinery; the legacy global model (untouched by up()) remains intact. Promotion
  // catalog rows are dropped with the table; the actual ridx_* indexes they referenced are dropped here too.
  return pool.query(`
    DO $$
    DECLARE r record;
    BEGIN
      IF to_regclass('workspace.promoted_field') IS NOT NULL THEN
        FOR r IN SELECT index_name FROM workspace.promoted_field LOOP
          EXECUTE format('DROP INDEX IF EXISTS workspace.%I', r.index_name);
        END LOOP;
      END IF;
    END $$;
    DROP FUNCTION IF EXISTS workspace.unpromote_record_field(text, text);
    DROP FUNCTION IF EXISTS workspace.promote_record_field(text, text, text);
    DROP TABLE IF EXISTS workspace.promoted_field;
  `);
};
