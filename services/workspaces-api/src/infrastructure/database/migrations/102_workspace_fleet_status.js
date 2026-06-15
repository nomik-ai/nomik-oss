// 🟡 INFRASTRUCTURE LAYER — WS-CONNECTORS-PLATFORM: workspace fleet-execution gate.
//
// Adds workspace.workspaces.fleet_status — the boolean (encoded as a 2-value
// enum for future extensibility) that gates fleet agent execution. The
// runtime-api session-create handler reads this; when 'dormant', any session
// of type='fleet' returns 412 with a connect-flow deep link. Nomik sessions
// (type='oracle') bypass — they run on Nomik-hosted Sonnet (WS-ORACLE).
//
// fleet_status is automatically recomputed by a trigger on every mutation of
// workspace.connector_binding: any active LLM-kind binding (anthropic, openai,
// google) flips the workspace to 'active'; removing the last active LLM
// binding flips it back to 'dormant'. The application never sets fleet_status
// directly — the trigger is the source of truth.
//
// Per D51 (reshaped 2026-05-24): the gate moved from workspace-creation to
// fleet-execution because Nomik runs free on Nomik-hosted Sonnet, so the
// user can sign up and meet Nomik with zero friction; only when they actually
// want a fleet agent to do work do they need a BYO LLM credential.
//
// The recompute function is SECURITY DEFINER so it can update workspaces
// across the workspace_select policy (the function is owned by the migration
// runner at create time — the postgres superuser — which has BYPASSRLS while
// the app role does NOT, honoring D50). The function's behavior is purely
// internal bookkeeping: it never takes user-controlled SQL.

exports.up = async function (pool) {
  return pool.query(`
    -- (1) Add fleet_status column. Default 'dormant' — every new workspace
    -- starts gated until an LLM connector is connected. The trigger below
    -- will flip it on the first active anthropic/openai/google binding.
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS fleet_status TEXT NOT NULL DEFAULT 'dormant'
        CHECK (fleet_status IN ('dormant', 'active'));

    -- (2) Recompute function: pure bookkeeping on workspace.workspaces based
    -- on the current state of workspace.connector_binding. Takes one workspace
    -- id; queries whether any active LLM binding exists; updates fleet_status.
    --
    -- SECURITY DEFINER: the trigger needs to update workspaces without being
    -- caught by the workspaces_select / workspaces_update policies, which
    -- depend on app.current_workspace + workspace_members. The function runs
    -- as its owner (postgres at migration time), which under D50 is the only
    -- BYPASSRLS principal in the system.
    --
    -- The function is internal-only: callable from the trigger and (manually)
    -- from migrations. App code never touches it directly — the trigger
    -- handles every binding mutation transparently.
    CREATE OR REPLACE FUNCTION workspace.recompute_fleet_status(p_workspace_id UUID)
    RETURNS VOID
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = pg_catalog, public, workspace
    AS $recompute$
    DECLARE
      has_llm BOOLEAN;
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM workspace.connector_binding
         WHERE workspace_id = p_workspace_id
           AND kind IN ('anthropic','openai','google')
           AND status = 'active'
      ) INTO has_llm;

      UPDATE workspace.workspaces
         SET fleet_status = CASE WHEN has_llm THEN 'active' ELSE 'dormant' END
       WHERE id = p_workspace_id;
    END
    $recompute$;

    -- (3) Trigger function: dispatches to recompute() with the correct
    -- workspace id depending on the operation (NEW for INSERT/UPDATE, OLD for
    -- DELETE). Returns NEW for non-DELETE (required for AFTER triggers on
    -- non-DELETE), OLD for DELETE.
    CREATE OR REPLACE FUNCTION workspace.connector_binding_fleet_status_tg()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $tg$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        PERFORM workspace.recompute_fleet_status(OLD.workspace_id);
        RETURN OLD;
      ELSE
        PERFORM workspace.recompute_fleet_status(NEW.workspace_id);
        RETURN NEW;
      END IF;
    END
    $tg$;

    -- (4) The trigger itself: fires after every connector_binding mutation.
    DROP TRIGGER IF EXISTS connector_binding_fleet_status ON workspace.connector_binding;
    CREATE TRIGGER connector_binding_fleet_status
      AFTER INSERT OR UPDATE OR DELETE ON workspace.connector_binding
      FOR EACH ROW EXECUTE FUNCTION workspace.connector_binding_fleet_status_tg();

    -- (5) Backfill: existing workspaces have no LLM bindings yet (greenfield),
    -- so they all stay 'dormant' from the column default. But run the
    -- recompute defensively so any pre-migration test fixtures with active
    -- LLM bindings (in CI scratch DBs) get the correct status.
    SELECT workspace.recompute_fleet_status(id) FROM workspace.workspaces;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS connector_binding_fleet_status ON workspace.connector_binding;
    DROP FUNCTION IF EXISTS workspace.connector_binding_fleet_status_tg();
    DROP FUNCTION IF EXISTS workspace.recompute_fleet_status(UUID);
    ALTER TABLE workspace.workspaces DROP COLUMN IF EXISTS fleet_status;
  `);
};
