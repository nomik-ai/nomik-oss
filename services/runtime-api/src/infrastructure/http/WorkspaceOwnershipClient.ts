// 🟡 INFRASTRUCTURE LAYER — control-plane ownership check for the runtime (WS1 Phase 2).
//
// Asks workspaces-api whether the caller owns a workspace, reusing the caller's own bearer:
// GET /v1/workspaces/:id is owner-scoped (findById(id, userId)) → 200 = owns, 404 = not owned,
// 401 = bad token. We treat ONLY 200 as owned, and fail closed on any error/timeout (a
// workspaces-api outage denies rather than leaks). Node 20 global fetch — no new dependency.

import appConfig from '../../config/environment';

// Host-side workspaces-api URL from the validated config. (The old standalone
// WORKSPACE_SERVICE_URL env var was a redundant third name for the same target
// — consolidated onto peers.workspacesApiUrl.)
const WORKSPACE_SERVICE_URL = appConfig.peers.workspacesApiUrl;
const TIMEOUT_MS = 5000;

export async function callerOwnsWorkspace(
  bearerToken: string | undefined,
  workspaceId: string
): Promise<boolean> {
  if (!bearerToken || !workspaceId) return false;
  try {
    const res = await fetch(
      `${WORKSPACE_SERVICE_URL}/v1/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        headers: { Authorization: `Bearer ${bearerToken}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }
    );
    return res.status === 200;
  } catch {
    return false; // fail closed
  }
}
