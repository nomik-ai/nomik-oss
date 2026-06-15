// 🔵 INFRASTRUCTURE LAYER — reads the operator's D45 context-prefs at session-create so runtime-api
// can inject them into the sandbox as OPERATOR_CONTEXT_PREFS_JSON.
//
// The agent worker ALREADY consumes that env (agent-worker/src/contextPrefs.ts → renderAgentContext),
// but nothing populated it: the inline env was never written, the on-host file was never written, and
// the HTTP fallback wanted a WORKER_AUTH_TOKEN runtime-api never mints (it injects AGENT_API_TOKEN,
// and `/members/me` with the agent's token would resolve the AGENT's prefs, not the operator's). So
// every operator's detail_level / altitude / quiet_hours / autonomy_dial / nudges were silently
// ignored — DEEP-AUDIT-2026-06-15 §2.2, "the single biggest hidden fiction".
//
// The prefs live in workspace.workspace_members.context_prefs (jsonb), keyed by principal_id — which is
// exactly the operatorUserId the session-create caller passes (SandboxSessionController stamps it as
// req.principal.id). Read under FORCEd workspace RLS via the same db.runInWorkspace path the vault
// reader uses; the app role already has SELECT on workspace_members. NEVER throws: any failure →
// undefined → no env var → the prompt is byte-identical to before (zero-regression, matching the
// loader's source-1 contract). No sandbox rebuild needed — the consumer already ships.

import { Database } from '@nomik/platform';
import type { Logger } from 'winston';

export class OperatorContextPrefsReader {
  constructor(
    private readonly db: Database,
    private readonly logger?: Logger,
  ) {}

  /** The operator's context-prefs as a compact JSON string for OPERATOR_CONTEXT_PREFS_JSON, or
   *  undefined when there are no meaningful prefs (or the read fails). */
  async getEnvJson(workspaceId: string, operatorPrincipalId: string): Promise<string | undefined> {
    if (!workspaceId || !operatorPrincipalId) return undefined;
    try {
      const prefs = await this.db.runInWorkspace({ workspaceId }, async () => {
        const r = await this.db.query<{ context_prefs: Record<string, unknown> | null }>(
          `SELECT context_prefs FROM workspace.workspace_members
            WHERE workspace_id = $1 AND principal_id = $2 LIMIT 1`,
          [workspaceId, operatorPrincipalId],
        );
        return r.rows[0]?.context_prefs ?? null;
      });
      return contextPrefsToEnvJson(prefs);
    } catch (err) {
      this.logger?.warn('operator context-prefs read failed; booting without prefs', {
        error: err instanceof Error ? err.message : String(err),
        workspaceId,
      });
      return undefined;
    }
  }
}

/** Pure decision: a non-empty prefs object → its JSON; null / non-object / empty {} → undefined (so a
 *  member who never set prefs yields no env var → a byte-identical prompt). Unit-locked in
 *  test/operator-context-prefs-test.ts. */
export function contextPrefsToEnvJson(prefs: unknown): string | undefined {
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) return undefined;
  if (Object.keys(prefs as Record<string, unknown>).length === 0) return undefined;
  return JSON.stringify(prefs);
}
