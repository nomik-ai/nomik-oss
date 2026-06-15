// 🟡 INFRASTRUCTURE LAYER — B1 Records Plane P0.1 (RECORDS-PLANE-SPEC.md §2/§3/§6).
//
// The generic typed-records ("Airtable engine") the SMB suite rides on: one shared
// `record` table (hybrid JSONB) keyed by a per-workspace `object_type` schema
// registry, generic typed relations (`record_link`), an activity timeline
// (`record_event`), and saved views (`record_view`). FORCE-RLS isolates every table
// on `app.current_workspace`; a BEFORE-trigger enforces each record's `fields`
// against its type's registered JSON Schema.
//
// JSON-Schema validation runs in PURE SQL — the `validate_json_schema` function is
// gavinwahl/postgres-json-schema (MIT), namespaced into the `workspace` schema and
// embedded here so it needs NO binary extension (the stock pgvector image lacks
// pg_jsonschema). Operator decision 2026-06-06 = the spec's §16-D2 pure-SQL fallback;
// the Rust extension can replace it later (identical trigger shape) if perf demands.
// `format` keywords are advisory (validator ignores them, per JSON-Schema); the app
// layer (zod) does format + cross-field rules — the DB floor enforces
// type/required/enum/range/length, which is the non-bypassable guarantee.

exports.up = async function (pool) {
  return pool.query(`
    -- ── Pure-SQL JSON-Schema validator (postgres-json-schema, gavinwahl, MIT) ────
    CREATE OR REPLACE FUNCTION workspace._validate_json_schema_type(type text, data jsonb) RETURNS boolean AS $f$
    BEGIN
      IF type = 'integer' THEN
        IF jsonb_typeof(data) != 'number' THEN
          RETURN false;
        END IF;
        IF trunc(data::text::numeric) != data::text::numeric THEN
          RETURN false;
        END IF;
      ELSE
        IF type != jsonb_typeof(data) THEN
          RETURN false;
        END IF;
      END IF;
      RETURN true;
    END;
    $f$ LANGUAGE plpgsql IMMUTABLE;

    CREATE OR REPLACE FUNCTION workspace.validate_json_schema(schema jsonb, data jsonb, root_schema jsonb DEFAULT NULL) RETURNS boolean AS $f$
    DECLARE
      prop text;
      item jsonb;
      path text[];
      types text[];
      pattern text;
      props text[];
    BEGIN
      IF root_schema IS NULL THEN
        root_schema = schema;
      END IF;

      IF schema ? 'type' THEN
        IF jsonb_typeof(schema->'type') = 'array' THEN
          types = ARRAY(SELECT jsonb_array_elements_text(schema->'type'));
        ELSE
          types = ARRAY[schema->>'type'];
        END IF;
        IF (SELECT NOT bool_or(workspace._validate_json_schema_type(type, data)) FROM unnest(types) type) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'properties' THEN
        FOR prop IN SELECT jsonb_object_keys(schema->'properties') LOOP
          IF data ? prop AND NOT workspace.validate_json_schema(schema->'properties'->prop, data->prop, root_schema) THEN
            RETURN false;
          END IF;
        END LOOP;
      END IF;

      IF schema ? 'required' AND jsonb_typeof(data) = 'object' THEN
        IF NOT ARRAY(SELECT jsonb_object_keys(data)) @>
               ARRAY(SELECT jsonb_array_elements_text(schema->'required')) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'items' AND jsonb_typeof(data) = 'array' THEN
        IF jsonb_typeof(schema->'items') = 'object' THEN
          FOR item IN SELECT jsonb_array_elements(data) LOOP
            IF NOT workspace.validate_json_schema(schema->'items', item, root_schema) THEN
              RETURN false;
            END IF;
          END LOOP;
        ELSE
          IF NOT (
            SELECT bool_and(i > jsonb_array_length(schema->'items') OR workspace.validate_json_schema(schema->'items'->(i::int - 1), elem, root_schema))
            FROM jsonb_array_elements(data) WITH ORDINALITY AS t(elem, i)
          ) THEN
            RETURN false;
          END IF;
        END IF;
      END IF;

      IF jsonb_typeof(schema->'additionalItems') = 'boolean' and NOT (schema->'additionalItems')::text::boolean AND jsonb_typeof(schema->'items') = 'array' THEN
        IF jsonb_array_length(data) > jsonb_array_length(schema->'items') THEN
          RETURN false;
        END IF;
      END IF;

      IF jsonb_typeof(schema->'additionalItems') = 'object' THEN
        IF NOT (
            SELECT bool_and(workspace.validate_json_schema(schema->'additionalItems', elem, root_schema))
            FROM jsonb_array_elements(data) WITH ORDINALITY AS t(elem, i)
            WHERE i > jsonb_array_length(schema->'items')
          ) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'minimum' AND jsonb_typeof(data) = 'number' THEN
        IF data::text::numeric < (schema->>'minimum')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'maximum' AND jsonb_typeof(data) = 'number' THEN
        IF data::text::numeric > (schema->>'maximum')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF COALESCE((schema->'exclusiveMinimum')::text::bool, FALSE) THEN
        IF data::text::numeric = (schema->>'minimum')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF COALESCE((schema->'exclusiveMaximum')::text::bool, FALSE) THEN
        IF data::text::numeric = (schema->>'maximum')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'anyOf' THEN
        IF NOT (SELECT bool_or(workspace.validate_json_schema(sub_schema, data, root_schema)) FROM jsonb_array_elements(schema->'anyOf') sub_schema) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'allOf' THEN
        IF NOT (SELECT bool_and(workspace.validate_json_schema(sub_schema, data, root_schema)) FROM jsonb_array_elements(schema->'allOf') sub_schema) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'oneOf' THEN
        IF 1 != (SELECT COUNT(*) FROM jsonb_array_elements(schema->'oneOf') sub_schema WHERE workspace.validate_json_schema(sub_schema, data, root_schema)) THEN
          RETURN false;
        END IF;
      END IF;

      IF COALESCE((schema->'uniqueItems')::text::boolean, false) THEN
        IF (SELECT COUNT(*) FROM jsonb_array_elements(data)) != (SELECT count(DISTINCT val) FROM jsonb_array_elements(data) val) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'additionalProperties' AND jsonb_typeof(data) = 'object' THEN
        props := ARRAY(
          SELECT key
          FROM jsonb_object_keys(data) key
          WHERE key NOT IN (SELECT jsonb_object_keys(schema->'properties'))
            AND NOT EXISTS (SELECT * FROM jsonb_object_keys(schema->'patternProperties') pat WHERE key ~ pat)
        );
        IF jsonb_typeof(schema->'additionalProperties') = 'boolean' THEN
          IF NOT (schema->'additionalProperties')::text::boolean AND jsonb_typeof(data) = 'object' AND NOT props <@ ARRAY(SELECT jsonb_object_keys(schema->'properties')) THEN
            RETURN false;
          END IF;
        ELSEIF NOT (
          SELECT bool_and(workspace.validate_json_schema(schema->'additionalProperties', data->key, root_schema))
          FROM unnest(props) key
        ) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? '$ref' THEN
        path := ARRAY(
          SELECT regexp_replace(regexp_replace(path_part, '~1', '/'), '~0', '~')
          FROM UNNEST(regexp_split_to_array(schema->>'$ref', '/')) path_part
        );
        IF NOT workspace.validate_json_schema(root_schema #> path[2:array_length(path, 1)], data, root_schema) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'enum' THEN
        IF NOT EXISTS (SELECT * FROM jsonb_array_elements(schema->'enum') val WHERE val = data) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'minLength' AND jsonb_typeof(data) = 'string' THEN
        IF char_length(data #>> '{}') < (schema->>'minLength')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'maxLength' AND jsonb_typeof(data) = 'string' THEN
        IF char_length(data #>> '{}') > (schema->>'maxLength')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'not' THEN
        IF workspace.validate_json_schema(schema->'not', data, root_schema) THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'maxProperties' AND jsonb_typeof(data) = 'object' THEN
        IF (SELECT count(*) FROM jsonb_object_keys(data)) > (schema->>'maxProperties')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'minProperties' AND jsonb_typeof(data) = 'object' THEN
        IF (SELECT count(*) FROM jsonb_object_keys(data)) < (schema->>'minProperties')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'maxItems' AND jsonb_typeof(data) = 'array' THEN
        IF (SELECT count(*) FROM jsonb_array_elements(data)) > (schema->>'maxItems')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'minItems' AND jsonb_typeof(data) = 'array' THEN
        IF (SELECT count(*) FROM jsonb_array_elements(data)) < (schema->>'minItems')::numeric THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'dependencies' THEN
        FOR prop IN SELECT jsonb_object_keys(schema->'dependencies') LOOP
          IF data ? prop THEN
            IF jsonb_typeof(schema->'dependencies'->prop) = 'array' THEN
              IF NOT (SELECT bool_and(data ? dep) FROM jsonb_array_elements_text(schema->'dependencies'->prop) dep) THEN
                RETURN false;
              END IF;
            ELSE
              IF NOT workspace.validate_json_schema(schema->'dependencies'->prop, data, root_schema) THEN
                RETURN false;
              END IF;
            END IF;
          END IF;
        END LOOP;
      END IF;

      IF schema ? 'pattern' AND jsonb_typeof(data) = 'string' THEN
        IF (data #>> '{}') !~ (schema->>'pattern') THEN
          RETURN false;
        END IF;
      END IF;

      IF schema ? 'patternProperties' AND jsonb_typeof(data) = 'object' THEN
        FOR prop IN SELECT jsonb_object_keys(data) LOOP
          FOR pattern IN SELECT jsonb_object_keys(schema->'patternProperties') LOOP
            IF prop ~ pattern AND NOT workspace.validate_json_schema(schema->'patternProperties'->pattern, data->prop, root_schema) THEN
              RETURN false;
            END IF;
          END LOOP;
        END LOOP;
      END IF;

      IF schema ? 'multipleOf' AND jsonb_typeof(data) = 'number' THEN
        IF data::text::numeric % (schema->>'multipleOf')::numeric != 0 THEN
          RETURN false;
        END IF;
      END IF;

      RETURN true;
    END;
    $f$ LANGUAGE plpgsql IMMUTABLE;

    -- ── 2.1 object_type — the schema registry (one row per type per workspace) ──
    CREATE TABLE IF NOT EXISTS workspace.object_type (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      key           TEXT NOT NULL,
      label         TEXT NOT NULL,
      field_schema  JSONB NOT NULL,
      relations     JSONB NOT NULL DEFAULT '[]',
      system        BOOLEAN NOT NULL DEFAULT false,
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (workspace_id, key),
      -- The registered schema must itself be a JSON object. (Full JSON-Schema
      -- meta-validation is a P0.x nicety; the per-record trigger below does the
      -- load-bearing enforcement.)
      CONSTRAINT object_type_schema_is_object CHECK ( jsonb_typeof(field_schema) = 'object' )
    );

    -- ── 2.2 record — the row store (one table for ALL types; hybrid JSONB) ──
    CREATE TABLE IF NOT EXISTS workspace.record (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      object_type   TEXT NOT NULL,
      fields        JSONB NOT NULL DEFAULT '{}',
      status        TEXT,
      owner_principal_id UUID,
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
      -- Generated columns (f_*) are added per promoted field by the engine in P0.2, not here.
    );

    -- ── 2.3 record_link — generic typed relations with REAL FK integrity ──
    CREATE TABLE IF NOT EXISTS workspace.record_link (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      relation_kind TEXT NOT NULL,
      from_record   UUID NOT NULL REFERENCES workspace.record(id) ON DELETE CASCADE,
      to_record     UUID NOT NULL REFERENCES workspace.record(id) ON DELETE CASCADE,
      payload       JSONB NOT NULL DEFAULT '{}',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (relation_kind, from_record, to_record)
    );

    -- ── 2.4 record_event — the activity timeline + BI/analytics source (B6) ──
    CREATE TABLE IF NOT EXISTS workspace.record_event (
      id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      record_id     UUID NOT NULL REFERENCES workspace.record(id) ON DELETE CASCADE,
      kind          TEXT NOT NULL,
      actor_principal_id UUID,
      payload       JSONB NOT NULL DEFAULT '{}',
      at            TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- ── 2.5 record_view — saved presentations ──
    CREATE TABLE IF NOT EXISTS workspace.record_view (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id  UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      object_type   TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('table','kanban','calendar','form','gallery')),
      config        JSONB NOT NULL DEFAULT '{}',
      public_slug   TEXT UNIQUE,                      -- RESERVED for B4 (deferred); stays NULL
      created_by_principal_id UUID,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- ── Indexes — workspace_id-leading (RLS predicate rides the leading col) ──
    CREATE INDEX IF NOT EXISTS idx_record_ws_type        ON workspace.record(workspace_id, object_type);
    CREATE INDEX IF NOT EXISTS idx_record_link_ws_from   ON workspace.record_link(workspace_id, from_record, relation_kind);
    CREATE INDEX IF NOT EXISTS idx_record_link_ws_to     ON workspace.record_link(workspace_id, to_record, relation_kind);
    CREATE INDEX IF NOT EXISTS idx_record_event_ws_rec   ON workspace.record_event(workspace_id, record_id, at);
    CREATE INDEX IF NOT EXISTS idx_record_view_ws_type   ON workspace.record_view(workspace_id, object_type);

    -- ── Per-record validation trigger — unknown-type reject + schema floor ──
    CREATE OR REPLACE FUNCTION workspace.record_validate() RETURNS trigger AS $$
    DECLARE schema jsonb;
    BEGIN
      SELECT field_schema INTO schema FROM workspace.object_type
       WHERE workspace_id = NEW.workspace_id AND key = NEW.object_type;
      IF schema IS NULL THEN
        RAISE EXCEPTION 'unknown object_type % for workspace %', NEW.object_type, NEW.workspace_id
          USING ERRCODE = 'check_violation';
      END IF;
      IF NOT workspace.validate_json_schema(schema, NEW.fields) THEN
        RAISE EXCEPTION 'record fields fail schema for object_type %', NEW.object_type
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS record_validate_trg ON workspace.record;
    CREATE TRIGGER record_validate_trg BEFORE INSERT OR UPDATE ON workspace.record
      FOR EACH ROW EXECUTE FUNCTION workspace.record_validate();

    -- ── RLS — FORCEd, InitPlan-cached, fail-closed, uuid-cast (spec §6.1) ──
    -- USING/WITH CHECK wrap the GUC read in a scalar subquery → planner evaluates it
    -- once per query (InitPlan), NULLIF makes an unset GUC yield NULL → zero rows
    -- (fail-closed), and ::uuid lets the predicate ride the workspace_id index.
    ALTER TABLE workspace.object_type  ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.object_type  FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS object_type_ws_isolation ON workspace.object_type;
    CREATE POLICY object_type_ws_isolation ON workspace.object_type FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    ALTER TABLE workspace.record       ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.record       FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS record_ws_isolation ON workspace.record;
    CREATE POLICY record_ws_isolation ON workspace.record FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    ALTER TABLE workspace.record_link  ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.record_link  FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS record_link_ws_isolation ON workspace.record_link;
    CREATE POLICY record_link_ws_isolation ON workspace.record_link FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    ALTER TABLE workspace.record_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.record_event FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS record_event_ws_isolation ON workspace.record_event;
    CREATE POLICY record_event_ws_isolation ON workspace.record_event FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );

    ALTER TABLE workspace.record_view  ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.record_view  FORCE  ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS record_view_ws_isolation ON workspace.record_view;
    CREATE POLICY record_view_ws_isolation ON workspace.record_view FOR ALL
      USING      ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid )
      WITH CHECK ( workspace_id = (SELECT NULLIF(current_setting('app.current_workspace', true), ''))::uuid );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS record_validate_trg ON workspace.record;
    DROP FUNCTION IF EXISTS workspace.record_validate;
    DROP TABLE IF EXISTS workspace.record_view;
    DROP TABLE IF EXISTS workspace.record_event;
    DROP TABLE IF EXISTS workspace.record_link;
    DROP TABLE IF EXISTS workspace.record;
    DROP TABLE IF EXISTS workspace.object_type;
    DROP FUNCTION IF EXISTS workspace.validate_json_schema(jsonb, jsonb, jsonb);
    DROP FUNCTION IF EXISTS workspace._validate_json_schema_type(text, jsonb);
  `);
};
