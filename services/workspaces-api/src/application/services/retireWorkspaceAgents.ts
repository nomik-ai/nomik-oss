// 🟢 APPLICATION — retire a workspace's agents on soft-archive.
//
// D49 soft-archive flips `workspace.workspaces.is_archived = true` and the
// WorkspaceTeardownSweeper then tears down the workspace's sandbox containers
// (archived workspaces MUST NOT have running sandboxes). But nothing flipped
// the agent ROWS, so they lingered at `status='active'` forever — the
// StuckAgentReconciler deliberately skips archived workspaces (so it never
// resurrects them) which also meant nothing ever retired them. Result:
// hundreds of zombie "active" agents in dead workspaces, polluting the
// backoffice agents panel.
//
// This closes that gap at the source: when a workspace is archived, retire its
// agents — `status='retired'` + clear the (now-dead) runtime binding, matching
// the per-agent retire semantics in agents-api adminS2sRoutes `/agents/:id/retire`.
//
// Cross-schema write via withSuperuserClient: agent.agents is owned by
// agents-api and FORCE-RLS'd; the workspaces-api app role can't write it, and
// a no-context query would be RLS-denied anyway. Same rationale + pattern as
// StuckAgentReconciler.clearStaleSession. Scoped by workspace_id so the
// superuser write can't bleed across tenants.

import type { Logger } from 'winston';
import { withSuperuserClient } from '@nomik/platform';

const RETIRE_SQL = `
  UPDATE agent.agents
     SET status = 'retired',
         runtime_session_id = NULL,
         runtime_container_id = NULL,
         updated_at = NOW()
   WHERE workspace_id = $1::uuid
     AND status <> 'retired'
`;

/** Retire every non-retired agent in the workspace. Idempotent (no-op once
 *  all are retired). Fail-soft: a failure here must NOT block the archive — it
 *  logs and returns. SUPERUSER_DATABASE_URL unset → quiet no-op (degraded). */
export async function retireWorkspaceAgents(workspaceId: string, logger: Logger): Promise<void> {
  try {
    const result = await withSuperuserClient((c) => c.query(RETIRE_SQL, [workspaceId]));
    if (result === null) {
      logger.warn('retireWorkspaceAgents: SUPERUSER_DATABASE_URL unset — agents not retired on archive', { workspaceId });
      return;
    }
    if (result.rowCount && result.rowCount > 0) {
      logger.info('retireWorkspaceAgents: agents retired on archive', { workspaceId, retired: result.rowCount });
    }
  } catch (err) {
    logger.warn('retireWorkspaceAgents: failed (archive proceeds anyway)', {
      workspaceId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
