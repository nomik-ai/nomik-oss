// 🟡 INFRASTRUCTURE LAYER — B1 Records Plane: make date/datetime field promotion actually work.
//
// BUG (latent since 197): `workspace.promote_record_field` built every promoted column as
// `(fields->>'key')::<type>` STORED. For `date`/`timestamptz` that cast is STABLE (its result
// depends on the session DateStyle/TimeZone), and Postgres rejects a STABLE expression in a
// STORED generated column with `42P17 generation expression is not immutable`. Only `text`/
// `numeric`/`integer`/`boolean` casts are immutable — so the only fields ever promoted to date
// were... none (CONTACT promotes tier:text + lifetime_value:numeric; the Context types are all
// un-promoted). The first attempt to promote a `date`/`datetime` field 500s. This blocks any
// sort/filter/calendar over a date column.
//
// FIX: route the two non-immutable casts through purpose-built IMMUTABLE wrapper functions. This
// is the canonical Postgres pattern for date-bearing generated columns / expression indexes. It is
// SOUND here — not a blanket "lie to the planner" — because the value space is pinned UPSTREAM:
//   • `date`     is enforced as `^\d{4}-\d{2}-\d{2}$` (fieldSchema.ts baseZod) — ISO calendar dates
//                parse identically under every DateStyle, so `text::date` is genuinely deterministic.
//   • `datetime` is enforced as RFC-3339 (`z.string().datetime()`, explicit `Z`/offset) — an
//                instant with an explicit zone parses identically under every TimeZone.
// The same field_schema is enforced by the DB validation trigger (mig 196) before any row is
// written, so a value that could expose the casts' latent variability can never reach the column.
// We KEEP the real `date`/`timestamptz` column types (correct ORDER BY / range / keyset), and the
// repository is unchanged — it reads the column's pg type from information_schema either way.

exports.up = async function (pool) {
  return pool.query(`
    -- Immutable cast wrappers (STRICT → NULL in ⇒ NULL out, so an absent field stays NULL).
    -- IMMUTABLE is sound only for the ISO/RFC-3339 formats the schema floor guarantees (see header).
    CREATE OR REPLACE FUNCTION workspace.jsonb_iso_to_date(p text)
      RETURNS date LANGUAGE sql IMMUTABLE STRICT AS $fn$ SELECT p::date $fn$;
    CREATE OR REPLACE FUNCTION workspace.jsonb_iso_to_timestamptz(p text)
      RETURNS timestamptz LANGUAGE sql IMMUTABLE STRICT AS $fn$ SELECT p::timestamptz $fn$;

    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_field text, p_type text)
      RETURNS void
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
    DECLARE
      col  text;
      idx  text;
      expr text;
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

      -- Per-type generation expression (cast pinned in the schema, decided once, §5.1). The two
      -- STABLE casts go through the IMMUTABLE wrappers; the rest cast inline (already immutable).
      -- %L quotes the JSON key literal; the function names are fixed; p_type is allowlist-checked.
      IF p_type = 'date' THEN
        expr := format('workspace.jsonb_iso_to_date(fields->>%L)', p_field);
      ELSIF p_type = 'timestamptz' THEN
        expr := format('workspace.jsonb_iso_to_timestamptz(fields->>%L)', p_field);
      ELSE
        expr := format('(fields->>%L)::%s', p_field, p_type);
      END IF;

      EXECUTE format(
        'ALTER TABLE workspace.record ADD COLUMN IF NOT EXISTS %I %s GENERATED ALWAYS AS (%s) STORED',
        col, p_type, expr
      );
      -- Tenant-leading composite (§5.2): workspace_id leads (RLS predicate rides it), then
      -- object_type, then the promoted column, then id (the mandatory keyset tiebreaker).
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, object_type, %I, id)',
        idx, col
      );
    END;
    $$;
  `);
};

exports.down = async function (pool) {
  // Restore the pre-234 function body (date/timestamptz promotion broken again) and drop the
  // wrappers. Promoted columns themselves are untouched (this only changes how NEW ones are built).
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
      EXECUTE format(
        'ALTER TABLE workspace.record ADD COLUMN IF NOT EXISTS %I %s GENERATED ALWAYS AS ((fields->>%L)::%s) STORED',
        col, p_type, p_field, p_type
      );
      EXECUTE format(
        'CREATE INDEX IF NOT EXISTS %I ON workspace.record (workspace_id, object_type, %I, id)',
        idx, col
      );
    END;
    $$;
    DROP FUNCTION IF EXISTS workspace.jsonb_iso_to_timestamptz(text);
    DROP FUNCTION IF EXISTS workspace.jsonb_iso_to_date(text);
  `);
};
