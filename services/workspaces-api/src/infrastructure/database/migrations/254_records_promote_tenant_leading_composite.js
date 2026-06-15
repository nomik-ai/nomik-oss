// 🟡 INFRASTRUCTURE LAYER — Records Plane: tenant-leading, keyset-ready composite expression indexes (NFR: Performant).
//
// Migration 250 built per-type promotion as a BARE single-column expression index `((fields->>'k')::type)
// WHERE object_type='deal'`. That is sargable, but it loses the multi-tenant selectivity the legacy composite
// `(workspace_id, object_type, f_<k>, id)` gave: an `ORDER BY <expr> LIMIT n` would scan OTHER workspaces'
// rows of that type before the workspace_id filter kept n. This migration upgrades `promote_record_field` to
// build the SOTA equivalent — `(workspace_id, <expr>, id) WHERE object_type=<type>` — and rebuilds the indexes
// already created. workspace_id leads (the RLS predicate + the explicit fence ride it → seek straight to the
// tenant), then the promoted expression (range/sort), then id (the mandatory keyset tiebreaker). object_type
// is a constant inside the partial index, so it needn't be a column. The repository query is UNCHANGED — only
// the index shape improves; the planner matches the same WHERE/ORDER BY expressions.

exports.up = async function (pool) {
  // 1. Redefine the promotion function to build the tenant-leading composite expression index.
  await pool.query(`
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

      idx := 'ridx_' || substr(md5(p_object_type || ':' || p_field), 1, 24);

      IF p_type = 'date' THEN
        expr := format('workspace.jsonb_iso_to_date(fields->>%L)', p_field);
      ELSIF p_type = 'timestamptz' THEN
        expr := format('workspace.jsonb_iso_to_timestamptz(fields->>%L)', p_field);
      ELSE
        expr := format('((fields->>%L)::%s)', p_field, p_type);
      END IF;

      -- Tenant-leading, keyset-ready composite: workspace_id (seek to the tenant) → the promoted expression
      -- (range/sort) → id (keyset tiebreaker). Partial on object_type (a constant within the index).
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, %s, id) WHERE object_type = %L',
        idx, expr, p_object_type
      );

      INSERT INTO workspace.promoted_field (object_type, field, pg_type, index_name)
      VALUES (p_object_type, p_field, p_type, idx)
      ON CONFLICT (object_type, field)
        DO UPDATE SET pg_type = EXCLUDED.pg_type, index_name = EXCLUDED.index_name;
    END;
    $$;
  `);

  // 2. Rebuild every existing per-type index with the new composite shape (drop the bare index, re-promote).
  await pool.query(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN SELECT object_type, field, pg_type, index_name FROM workspace.promoted_field LOOP
        EXECUTE format('DROP INDEX IF EXISTS workspace.%I', r.index_name);
        PERFORM workspace.promote_record_field(r.object_type, r.field, r.pg_type);
      END LOOP;
    END $$;
  `);
};

exports.down = async function () {
  // No-op: the tenant-leading composite strictly dominates the bare shape; we never revert to the inferior
  // index. (The function definition persists; a re-up is idempotent.)
};
