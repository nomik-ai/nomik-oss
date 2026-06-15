// 🟡 INFRASTRUCTURE LAYER — B1 Records Plane P0.2: field promotion (RECORDS-PLANE-SPEC §5.1/§5.2).
//
// "Promote a field to a generated column" is a first-class engine op: when an object_type
// marks a field sortable/filterable, the engine adds a STORED generated column derived from
// `fields->>'<key>'` + a tenant-leading composite B-tree. Generated columns are stored inline
// so filter/sort/keyset never de-TOAST the big `fields` document, and only a real column
// supports range / ORDER BY / GROUP BY / keyset cursors (§5.1).
//
// The ALTER is DDL — the least-privilege app role (agentworkspace_app) can't run it. So
// promotion goes through `workspace.promote_record_field()`, a SECURITY DEFINER function owned
// by the migration superuser. It STRICT-VALIDATES its inputs (field key against a tight regex,
// pg type against a fixed allowlist) and builds the DDL with format(%I)/%L — so a caller can
// only ever add an `f_<validfield>` generated column, never inject SQL (§7.1). The HTTP route
// is additionally owner-gated (a generated column is a shared-table schema change).

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_field text, p_type text)
      RETURNS void
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
    DECLARE
      col text;
      idx text;
      allowed text[] := ARRAY['text','numeric','integer','boolean','timestamptz','date'];
    BEGIN
      -- Identifier safety: the field key is interpolated into DDL (column name + JSON path +
      -- index name), so it must match a strict shape — no SQL metacharacters can survive.
      IF p_field !~ '^[a-z][a-z0-9_]{0,40}$' THEN
        RAISE EXCEPTION 'invalid field key % (must match ^[a-z][a-z0-9_]{0,40}$)', p_field
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT (p_type = ANY(allowed)) THEN
        RAISE EXCEPTION 'unsupported promotion type % (allowed: %)', p_type, allowed
          USING ERRCODE = 'check_violation';
      END IF;

      col := 'f_' || p_field;
      idx := 'idx_record_f_' || p_field;

      -- Cast is pinned in the schema (decided once) so every query is consistent (§5.1). %I quotes
      -- the column name, %L the JSON key literal; %s for the type is safe — it's allowlist-checked above.
      EXECUTE format(
        'ALTER TABLE workspace.record ADD COLUMN IF NOT EXISTS %I %s GENERATED ALWAYS AS ((fields->>%L)::%s) STORED',
        col, p_type, p_field, p_type
      );
      -- Tenant-leading composite (§5.2): workspace_id leads (RLS predicate rides it), then
      -- object_type, then the promoted column, then id (the mandatory keyset tiebreaker).
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, object_type, %I, id)',
        idx, col
      );
    END;
    $$;

    -- Seed promotions for the P0.1 canonical CONTACT type so the query/view + keyset path has a
    -- real promoted+indexed surface from day one (§3 CONTACT: tier filter, lifetime_value sort).
    SELECT workspace.promote_record_field('tier', 'text');
    SELECT workspace.promote_record_field('lifetime_value', 'numeric');
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_record_f_lifetime_value;
    DROP INDEX IF EXISTS workspace.idx_record_f_tier;
    ALTER TABLE workspace.record DROP COLUMN IF EXISTS f_lifetime_value;
    ALTER TABLE workspace.record DROP COLUMN IF EXISTS f_tier;
    DROP FUNCTION IF EXISTS workspace.promote_record_field(text, text);
  `);
};
