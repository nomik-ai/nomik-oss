// 🟡 INFRASTRUCTURE LAYER — retire zombie agents in soft-archived workspaces.
//
// One-shot cleanup of the zombie class that polluted the backoffice agents
// panel: agents left at status='active' in workspaces that were soft-archived
// (workspace.workspaces.is_archived = true). D49 archive flips the workspace
// flag and the WorkspaceTeardownSweeper tears down their containers, but
// nothing ever flipped the agent ROWS — and StuckAgentReconciler deliberately
// skips archived workspaces, so they were never resurrected NOR retired. The
// panel faithfully showed 100+ "active" agents that can never run.
//
// The forward fix is in workspaces-api (retireWorkspaceAgents, called from
// both archive paths) so NEW archives don't accrue zombies. This migration
// cleans the EXISTING backlog.
//
// Idempotent: re-running retires nothing once all archived-workspace agents
// are 'retired'. Reads workspace.workspaces cross-schema (same consolidated DB,
// WS-ISO PR2) — exactly as migration 007 (Nomik backfill) does. Plain UPDATE,
// not a SECURITY DEFINER function, so no check_function_bodies guard needed.
//
// ⚠️ RLS CAVEAT: agent.agents is FORCE RLS. Post-D50 the migration runner
// connects as the demoted `agentworkspace_app` role (DATABASE_URL), which is
// NOT BYPASSRLS and carries no `app.current_workspace` GUC — so this UPDATE
// matches 0 rows under that role (RLS hides them). It takes effect only when
// migrations run as a privileged role (superuser / table owner / BYPASSRLS).
// On the demoted role it is a documented NO-OP. The forward fix
// (workspaces-api retireWorkspaceAgents, via withSuperuserClient) keeps NEW
// archives clean; an existing dirty environment's backlog is swept once
// out-of-band with a superuser connection (same UPDATE). Fresh clones have no
// archived-workspace zombies, so the no-op is harmless there.

exports.up = async function (pool) {
  return pool.query(`
    UPDATE agents a
       SET status = 'retired',
           runtime_session_id = NULL,
           runtime_container_id = NULL,
           updated_at = NOW()
      FROM workspace.workspaces w
     WHERE w.id = a.workspace_id
       AND w.is_archived = true
       AND a.status <> 'retired';
  `);
};

// No-op: we cannot reconstruct each agent's pre-retire status, and these rows
// belong to archived workspaces that must not host live agents anyway. Leaving
// them retired on rollback is the correct state.
exports.down = async function () {
  return Promise.resolve();
};
