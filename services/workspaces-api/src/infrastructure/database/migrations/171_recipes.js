// 🟡 INFRASTRUCTURE LAYER — backend-served recipe catalog.
//
// Recipes are the plain-language automation library a user searches from the
// topbar "Recipe" menu (docs/business/nomik-1000-use-cases.csv → seeded here).
// Picking one drops a templated brief into the Nomik chat; Nomik drives the
// connect → trust → run setup conversationally. So a recipe is a *brief +
// metadata* (NOT an executable DAG like workflows) — structurally the same
// global-system-catalog shape as workspace.templates (migration 104).
//
// System rows have workspace_id = NULL and are visible to every workspace via
// a SELECT-policy carve-out. tools_raw is the CSV's free-text "Tools needed";
// the seeder resolves it (via modules/connectors/capabilities.ts) into
// connector_kinds / capabilities / unresolved_tools so the menu can show
// whether a recipe is runnable with the workspace's current connectors.
//
// search_tsv is a STORED generated column over the prose fields, GIN-indexed —
// the menu searches it with websearch_to_tsquery (+ an ILIKE name fallback for
// short partial tokens). 1000 rows → trivial cost.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.recipes (
      id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id     UUID NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      ordinal          INTEGER NOT NULL,
      slug             VARCHAR(96) NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9._-]{0,95}$'),
      name             VARCHAR(200) NOT NULL,
      category         VARCHAR(120) NOT NULL DEFAULT '',
      paid_hook        SMALLINT NOT NULL DEFAULT 3 CHECK (paid_hook BETWEEN 1 AND 5),
      flow             TEXT NOT NULL DEFAULT '',
      who_for          TEXT NOT NULL DEFAULT '',
      pain             TEXT NOT NULL DEFAULT '',
      agents_do        TEXT NOT NULL DEFAULT '',
      value            TEXT NOT NULL DEFAULT '',
      tools_raw        TEXT NOT NULL DEFAULT '',
      setup            VARCHAR(8)  NOT NULL DEFAULT 'medium'  CHECK (setup IN ('easy','medium','hard')),
      autonomy         VARCHAR(16) NOT NULL DEFAULT 'suggest' CHECK (autonomy IN ('suggest','one-click','auto')),
      connector_kinds  TEXT[] NOT NULL DEFAULT '{}',
      capabilities     TEXT[] NOT NULL DEFAULT '{}',
      unresolved_tools TEXT[] NOT NULL DEFAULT '{}',
      search_tsv       TSVECTOR GENERATED ALWAYS AS (
        to_tsvector('english',
          coalesce(name,'')      || ' ' || coalesce(category,'') || ' ' ||
          coalesce(pain,'')      || ' ' || coalesce(who_for,'')  || ' ' ||
          coalesce(agents_do,'') || ' ' || coalesce(flow,''))
      ) STORED,
      created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One slug per (workspace) — system rows collapse to a sentinel UUID so a
    -- global recipe is unique without colliding with a future workspace-local one.
    CREATE UNIQUE INDEX IF NOT EXISTS recipes_slug_uniq
      ON workspace.recipes
      (COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid), slug);

    CREATE INDEX IF NOT EXISTS recipes_search_idx
      ON workspace.recipes USING GIN (search_tsv);

    CREATE INDEX IF NOT EXISTS recipes_category_idx
      ON workspace.recipes (category) WHERE workspace_id IS NULL;

    -- RLS — system rows (workspace_id IS NULL) visible to every workspace;
    -- workspace-local rows only inside the matching context.
    ALTER TABLE workspace.recipes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.recipes FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS recipes_select ON workspace.recipes;
    CREATE POLICY recipes_select ON workspace.recipes FOR SELECT
      USING (
        workspace_id IS NULL
        OR workspace_id::text = current_setting('app.current_workspace', true)
      );

    DROP POLICY IF EXISTS recipes_write ON workspace.recipes;
    CREATE POLICY recipes_write ON workspace.recipes FOR ALL
      USING (
        workspace_id IS NOT NULL
        AND workspace_id::text = current_setting('app.current_workspace', true)
      )
      WITH CHECK (
        workspace_id IS NOT NULL
        AND workspace_id::text = current_setting('app.current_workspace', true)
      );

    CREATE OR REPLACE FUNCTION workspace.recipes_touch_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS recipes_touch_updated_at ON workspace.recipes;
    CREATE TRIGGER recipes_touch_updated_at
      BEFORE UPDATE ON workspace.recipes
      FOR EACH ROW EXECUTE FUNCTION workspace.recipes_touch_updated_at();
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS recipes_touch_updated_at ON workspace.recipes;
    DROP FUNCTION IF EXISTS workspace.recipes_touch_updated_at();
    DROP TABLE IF EXISTS workspace.recipes;
  `);
};
