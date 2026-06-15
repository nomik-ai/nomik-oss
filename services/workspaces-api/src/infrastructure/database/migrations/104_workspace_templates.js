// 🟡 INFRASTRUCTURE LAYER — backend-served fleet + agent templates.
//
// Templates were frontend-static (apps/console-web/src/features/templates/
// data/*.ts) until now. Per D9 + the Nomik-instantiates-templates ask,
// they become a backend resource so:
//   1. Nomik (running in agent-runtime) can `list_templates` /
//      `instantiate_template` via S2S without compiling the frontend bundle.
//   2. Non-engineering verticals (Growth, Support, Product) can be authored
//      as data and ship without a frontend deploy.
//   3. Workspace-custom templates (admin-authored, workspace-local) get a
//      home without re-architecting the gallery.
//
// One table, two kinds:
//   kind='squad' → SquadTemplateSpec   { summary, proposedAutonomy, agents:[…] }
//   kind='agent' → AgentTemplateSpec   { badge, role, model, engine?, type,
//                                        expertise:[], skills?:[], personality?,
//                                        goals?:[], instructions? }
//
// System templates have workspace_id=NULL and are visible to every workspace
// via a SELECT-policy carve-out. Workspace-local templates are RLS-gated by
// the standard `current_setting('app.current_workspace')` pattern. The
// unique index uses a sentinel UUID for the NULL case so (slug='engineering')
// can exist once globally + once per workspace.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.templates (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    UUID NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      kind            VARCHAR(32) NOT NULL CHECK (kind IN ('squad', 'agent', 'connector', 'trigger')),
      slug            VARCHAR(64) NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
      name            VARCHAR(128) NOT NULL,
      tagline         TEXT,
      available       BOOLEAN NOT NULL DEFAULT TRUE,
      visibility      VARCHAR(16) NOT NULL DEFAULT 'workspace'
                      CHECK (visibility IN ('system', 'workspace', 'private')),
      spec            JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- One slug per (workspace, kind). System rows (workspace_id=NULL)
    -- collapse to a sentinel UUID via COALESCE so (NULL, 'squad', 'engineering')
    -- is unique across the global gallery without colliding with workspace rows.
    CREATE UNIQUE INDEX IF NOT EXISTS templates_slug_uniq
      ON workspace.templates
      (COALESCE(workspace_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, slug);

    CREATE INDEX IF NOT EXISTS templates_kind_available_idx
      ON workspace.templates (kind, available)
      WHERE workspace_id IS NULL;

    -- RLS — workspace-local rows visible only inside the matching workspace
    -- context; system rows (workspace_id IS NULL) visible to every workspace.
    ALTER TABLE workspace.templates ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.templates FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS templates_select ON workspace.templates;
    CREATE POLICY templates_select ON workspace.templates FOR SELECT
      USING (
        workspace_id IS NULL
        OR workspace_id::text = current_setting('app.current_workspace', true)
      );

    DROP POLICY IF EXISTS templates_write ON workspace.templates;
    CREATE POLICY templates_write ON workspace.templates FOR ALL
      USING (
        -- Writes only on workspace-local rows (system templates are seeded
        -- and immutable from the API; mutation goes through migrations).
        workspace_id IS NOT NULL
        AND workspace_id::text = current_setting('app.current_workspace', true)
      )
      WITH CHECK (
        workspace_id IS NOT NULL
        AND workspace_id::text = current_setting('app.current_workspace', true)
      );

    -- Touch updated_at on UPDATE — same trigger pattern as other workspace tables.
    CREATE OR REPLACE FUNCTION workspace.templates_touch_updated_at()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = now();
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS templates_touch_updated_at ON workspace.templates;
    CREATE TRIGGER templates_touch_updated_at
      BEFORE UPDATE ON workspace.templates
      FOR EACH ROW EXECUTE FUNCTION workspace.templates_touch_updated_at();
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS templates_touch_updated_at ON workspace.templates;
    DROP FUNCTION IF EXISTS workspace.templates_touch_updated_at();
    DROP TABLE IF EXISTS workspace.templates;
  `);
};
