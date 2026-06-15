// §3.8 multi-select filterability (RECORDS-NOTION-GRADE-SPEC) — the 'jsonb' promotion type.
//
// multi_select was the one field type that couldn't be filtered at all (an array can't be a scalar
// btree expression). Promotion gains a 'jsonb' variant: a per-type PARTIAL GIN INDEX on the array
// under the key —
//
//     CREATE INDEX ridx_<hash> ON workspace.record USING gin ((fields->'tags')) WHERE object_type='x'
//
// — default jsonb_ops, which serves all three new filter operators: `has` (@> containment),
// `has_any` (?| any element), `has_all` (?& all elements). jsonb_path_ops would be smaller but
// loses ?|/?&, so it's deliberately NOT used. Sorting on a jsonb field stays rejected at the query
// layer (filter-only). Same identifier guards, same catalog row, same index-name scheme, same
// unpromote path — only the index method differs.

exports.up = async function (pool) {
  await pool.query(`
    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_object_type text, p_field text, p_type text)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO 'workspace', 'public'
    AS $fn$
    DECLARE
      ident_re text   := '^[a-z][a-z0-9_]{0,40}$';
      allowed  text[] := ARRAY['text','numeric','integer','boolean','timestamptz','date','jsonb'];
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

      IF p_type = 'jsonb' THEN
        -- §3.8 multi_select: per-type partial GIN (default jsonb_ops → @> / ?| / ?&). Filter-only —
        -- no composite, no keyset role; the tenant fence joins via the workspace_id btree in-plan.
        EXECUTE format(
          'CREATE INDEX IF NOT EXISTS %I ON workspace.record USING gin ((fields->%L)) WHERE object_type = %L',
          idx, p_field, p_object_type
        );
      ELSE
        IF p_type = 'date' THEN
          expr := format('workspace.jsonb_iso_to_date(fields->>%L)', p_field);
        ELSIF p_type = 'timestamptz' THEN
          expr := format('workspace.jsonb_iso_to_timestamptz(fields->>%L)', p_field);
        ELSE
          expr := format('((fields->>%L)::%s)', p_field, p_type);
        END IF;

        -- Tenant-leading, keyset-ready composite: workspace_id (seek to the tenant) → the promoted
        -- expression (range/sort) → id (keyset tiebreaker). Partial on object_type.
        EXECUTE format(
          'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, %s, id) WHERE object_type = %L',
          idx, expr, p_object_type
        );
      END IF;

      INSERT INTO workspace.promoted_field (object_type, field, pg_type, index_name)
      VALUES (p_object_type, p_field, p_type, idx)
      ON CONFLICT (object_type, field)
        DO UPDATE SET pg_type = EXCLUDED.pg_type, index_name = EXCLUDED.index_name;
    END;
    $fn$;
  `);
};

exports.down = async function (pool) {
  // Restore the pre-§3.8 scalar-only function (mig 254 shape). Any existing jsonb promotions keep
  // working as plain indexes; unpromote_record_field still drops them by catalog name.
  await pool.query(`
    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_object_type text, p_field text, p_type text)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO 'workspace', 'public'
    AS $fn$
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

      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, %s, id) WHERE object_type = %L',
        idx, expr, p_object_type
      );

      INSERT INTO workspace.promoted_field (object_type, field, pg_type, index_name)
      VALUES (p_object_type, p_field, p_type, idx)
      ON CONFLICT (object_type, field)
        DO UPDATE SET pg_type = EXCLUDED.pg_type, index_name = EXCLUDED.index_name;
    END;
    $fn$;
  `);
};
