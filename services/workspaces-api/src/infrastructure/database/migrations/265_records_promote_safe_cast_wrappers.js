// 🟡 INFRASTRUCTURE LAYER — Records Plane: fault-tolerant promotion casts (cross-tenant write-DoS fix).
//
// RUNS LAST (after mig 257's §3.8 multi_select 'jsonb' GIN promotion) so this is the FINAL definition of
// workspace.promote_record_field. It is the UNION of two lineages that landed in parallel:
//   • mig 257 — the 'jsonb' promotion variant (per-type partial GIN for multi_select: @> / ?| / ?&).
//   • this    — fault-tolerant scalar casts (the security fix below).
// (Originally authored as mig 255; renumbered to 261 to clear a duplicate-255 collision with the
// concurrently-landed goals-on-records cutover, and to run AFTER 257 — otherwise 257 would overwrite the
// scalar branch with the hard cast and silently re-open the DoS + drift the index from the repository.)
//
// THE VULNERABILITY (cross-tenant write-DoS). Per-type promotion (mig 250→254) builds a PARTIAL EXPRESSION
// INDEX `(workspace_id, ((fields->>'k')::numeric), id) WHERE object_type='deal'`. The catalog
// `workspace.promoted_field` is keyed `(object_type, field)` — GLOBAL, no workspace_id — so that one index
// covers EVERY tenant's `deal` rows. The hard cast `((fields->>'k')::numeric)` is evaluated during INDEX
// MAINTENANCE on every tenant's `deal` write. So once workspace A promotes `("deal","company","numeric")`,
// any OTHER tenant inserting/updating a `deal` whose `company` is free text hits a hard `22P02 invalid input
// syntax for type numeric` → their write FAILS. A self-serve owner in tenant A can thereby break writes for
// every other tenant that uses the same object_type. Cross-tenant availability/integrity break.
//
// THE FIX (fault-tolerant casts — keep the global-per-type index, make the cast NULL-on-error). We route the
// three remaining hard casts (numeric/integer/boolean) through IMMUTABLE STRICT plpgsql wrappers that RETURN
// NULL on a bad cast instead of throwing — exactly as date/timestamptz already route through the mig-234 ISO
// wrappers. A foreign tenant's text `company` now indexes as NULL (sorts/filters as absent) rather than
// aborting the write. text needs no wrapper — `(fields->>%L)::text` never throws — so it stays inline. The
// 'jsonb' branch (multi_select) is a GIN index over the raw array, no scalar cast, so it is unaffected.
//
// PARITY CONTRACT: the planner only uses the partial index when the query's WHERE/ORDER BY expression is
// byte-identical to the index expression. `PostgresRecordsRepository.promotedExpr` emits the SAME wrappers
// (numeric/integer/boolean → workspace.jsonb_to_*(fields->>'k'); text → ((fields->>'k')::text);
// date/timestamptz → ISO wrappers; jsonb → (fields->'k')), so query→index matching is preserved.

exports.up = async function (pool) {
  // 1. IMMUTABLE STRICT safe-cast wrappers — NULL on a bad cast instead of 22P02. STRICT ⇒ NULL in ⇒ NULL out
  //    (an absent field stays NULL). These are sound in an index: deterministic per input, fault-tolerant.
  await pool.query(`
    CREATE OR REPLACE FUNCTION workspace.jsonb_to_numeric(p text)
      RETURNS numeric LANGUAGE plpgsql IMMUTABLE STRICT
      AS $fn$ BEGIN RETURN p::numeric; EXCEPTION WHEN others THEN RETURN NULL; END; $fn$;
    CREATE OR REPLACE FUNCTION workspace.jsonb_to_integer(p text)
      RETURNS integer LANGUAGE plpgsql IMMUTABLE STRICT
      AS $fn$ BEGIN RETURN p::integer; EXCEPTION WHEN others THEN RETURN NULL; END; $fn$;
    CREATE OR REPLACE FUNCTION workspace.jsonb_to_boolean(p text)
      RETURNS boolean LANGUAGE plpgsql IMMUTABLE STRICT
      AS $fn$ BEGIN RETURN p::boolean; EXCEPTION WHEN others THEN RETURN NULL; END; $fn$;
  `);

  // 2. Redefine promotion = UNION of mig 257 (the 'jsonb' GIN branch + 'jsonb' in the allowlist) and the
  //    fault-tolerant scalar casts. numeric/integer/boolean route through the wrappers above; date/timestamptz
  //    keep the mig-234 ISO wrappers; text stays inline; jsonb builds a partial GIN (multi_select).
  await pool.query(`
    CREATE OR REPLACE FUNCTION workspace.promote_record_field(p_object_type text, p_field text, p_type text)
      RETURNS void
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path = workspace, public
    AS $$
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
        -- §3.8 multi_select: per-type partial GIN (default jsonb_ops → @> / ?| / ?&). Filter-only — no
        -- composite, no keyset role; the tenant fence joins via the workspace_id btree in-plan. (mig 257)
        EXECUTE format(
          'CREATE INDEX IF NOT EXISTS %I ON workspace.record USING gin ((fields->%L)) WHERE object_type = %L',
          idx, p_field, p_object_type
        );
      ELSE
        -- Fault-tolerant per-type expression: a bad value in ANOTHER tenant's row of this object_type now
        -- indexes as NULL instead of aborting that tenant's write (the cross-tenant write-DoS fix). The
        -- string MUST stay byte-identical to PostgresRecordsRepository.promotedExpr (planner query→index parity).
        IF p_type = 'date' THEN
          expr := format('workspace.jsonb_iso_to_date(fields->>%L)', p_field);
        ELSIF p_type = 'timestamptz' THEN
          expr := format('workspace.jsonb_iso_to_timestamptz(fields->>%L)', p_field);
        ELSIF p_type = 'numeric' THEN
          expr := format('workspace.jsonb_to_numeric(fields->>%L)', p_field);
        ELSIF p_type = 'integer' THEN
          expr := format('workspace.jsonb_to_integer(fields->>%L)', p_field);
        ELSIF p_type = 'boolean' THEN
          expr := format('workspace.jsonb_to_boolean(fields->>%L)', p_field);
        ELSE
          expr := format('((fields->>%L)::text)', p_field);
        END IF;

        -- Tenant-leading, keyset-ready composite (unchanged from mig 254): workspace_id (seek to the tenant) →
        -- the promoted expression (range/sort) → id (keyset tiebreaker). Partial on object_type (a constant).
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
    $$;
  `);

  // 3. Rebuild every existing per-type index on the new fault-tolerant definition (drop, re-promote). Same
  //    DO-loop as mig 254/257. Any row that 22P02-failed to maintain the old hard-cast index is now indexable
  //    as NULL, so the rebuild can't be blocked by hostile data; jsonb promotions rebuild as GIN.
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
  // No-op: the fault-tolerant cast strictly dominates the hard cast (it can only NULL out values the hard cast
  // would have thrown on — and a thrown cast is the very DoS we're closing), so we never revert to it. The
  // wrapper functions + the redefined promote_record_field persist; a re-up is idempotent. (The repository's
  // promotedExpr emits the wrappers unconditionally, so even a partial revert would keep query→index parity.)
};
