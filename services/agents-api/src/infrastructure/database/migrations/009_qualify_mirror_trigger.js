// 🟡 INFRASTRUCTURE LAYER - WS7 follow-up: schema-qualify the principal-
//                                            workspace-member mirror function.
//
// Migration 008 created `principal_workspace_member_mirror()` with an
// unqualified `FROM agents a` reference in its plpgsql body. That worked at
// migration time (DB_SEARCH_PATH=agent), but the function is invoked AT
// RUNTIME from whatever session fires the trigger — and sessions that
// connect WITHOUT `search_path=agent` (the superuser oracle-backfill-test,
// any direct PG admin tool, the workspaces-api connection that has its own
// search_path) trip:
//
//   ERROR: relation "agents" does not exist at character 135
//
// Fix: CREATE OR REPLACE the function with `FROM agent.agents a`. The
// trigger keeps its attachment (we don't drop/recreate it); only the
// function body changes. The mirror BACKFILL block in 008 already ran +
// completed (it ran under search_path=agent during migration), so we don't
// re-run it.
//
// Additive + safe; rerunning is a no-op (CREATE OR REPLACE FUNCTION).

exports.up = async function (pool) {
  return pool.query(`
    CREATE OR REPLACE FUNCTION principal_workspace_member_mirror() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.type <> 'agent' OR NEW.agent_id IS NULL THEN
        RETURN NEW;
      END IF;
      INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
      SELECT a.workspace_id, NEW.id, 'member'
        FROM agent.agents a
       WHERE a.id = NEW.agent_id
         AND a.workspace_id IS NOT NULL
      ON CONFLICT (workspace_id, principal_id) DO NOTHING;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    -- The 008 sibling function (agent_workspace_member_mirror) has the same
    -- unqualified hazard waiting if the agents INSERT ever fires from a
    -- non-search_path session. Fix it preemptively — same pattern.
    CREATE OR REPLACE FUNCTION agent_workspace_member_mirror() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.workspace_id IS NULL THEN
        RETURN NEW;
      END IF;
      INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
      SELECT NEW.workspace_id, p.id, 'member'
        FROM identity.principals p
       WHERE p.agent_id = NEW.id
      ON CONFLICT (workspace_id, principal_id) DO NOTHING;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;
  `);
};

// No-op down. Reverting would require knowing what shape 008 left the
// function in (it'd be the unqualified-agents body). If you truly need to
// roll back, edit 008 in place or write a new migration with that body.
exports.down = async function (pool) {
  return pool.query(`SELECT 1`);
};
