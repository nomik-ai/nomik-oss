// 🟢 APPLICATION LAYER — Stuck-agent reconciler.
//
// Renamed from OracleReconciler (2026-05-25, PR3.3) — the original was named +
// scoped to Oracles (role='oracle') but the underlying recovery (re-fire
// agents-api `_s2s/start` for any agent in `status='active' AND
// runtime_session_id IS NULL`) is identical for fleet agents. The operator's
// hire-CFO repro had 3 stuck fleet agents (Designer/Writer/CFO) that this
// sweep never picked up before the role-agnostic fix.
//
// Two trigger paths:
//   1. Boot-time scan + periodic sweep (existing). Cross-tenant; uses
//      withSuperuserClient because RLS would deny a no-context query.
//   2. PR3.2 event-driven path: StuckAgentReviver subscribes to
//      `t.<wsId>.connector.activated` and calls `reconcileWorkspace(wsId)`
//      so a fresh provider connection brings stuck agents online within
//      milliseconds — not minutes.
//
// Idempotency: StartAgentUseCase short-circuits when the agent already has a
// runtime_session_id (R2-F6 guard). Concurrent reconcile + user-initiated
// start is safe — at most one extra HTTP roundtrip.
//
// The "ownerId" + "requestedBy" carried in the s2s body are the AGENT OWNER
// (read from agent.owner_id / auth.users). The original start was on their
// behalf; attributing the reconciler-driven retry to the same human keeps
// audit + cost accounting consistent.

import type { Logger } from 'winston';
import { createS2sFetch, withSuperuserClient, redactBody, captureException } from '@nomik/platform';
import { liveEnv } from '../../infrastructure/config/environment';
import appConfig from '@config/environment';

const SERVICE_NAME = 'workspaces-api';

// P3.1 — closes the P1.6 deferred migration. The reconciler runs on a 5min
// timer (no inbound request context), so X-Request-Id is OMITTED by the
// helper and the receiver mints its own — that's the documented unbound-ALS
// behaviour in the createS2sFetch contract.
const s2sFetch = createS2sFetch({ callerService: SERVICE_NAME });

export interface StuckAgentReconcilerOptions {
  /** Polling interval in ms. Default 5 minutes. Set to 0 to disable the
   *  interval (boot-time scan still runs). */
  readonly intervalMs?: number;
  /** Max stuck agents to process per sweep — defensive cap so a sudden agents-
   *  api outage doesn't queue thousands of retries at once. Default 50. */
  readonly batchSize?: number;
}

export interface ReconcileResult {
  readonly attempted: number;
  readonly succeeded: number;
  readonly failed: number;
}

interface StuckAgent {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly role: string;
  readonly ownerUserId: string;
  readonly ownerDisplayName: string;
  readonly ownerEmail: string | null;
  /** True when the agent has a `runtime_session_id` but the linked
   *  `sandbox.sandbox_sessions` row is terminated/error/missing. The refire
   *  path must clear the stale session id before calling /start, otherwise
   *  the agents-api StartAgentUseCase short-circuits on the stale id. */
  readonly hasStaleSession: boolean;
}

export class StuckAgentReconciler {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly intervalMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly logger: Logger,
    options: StuckAgentReconcilerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5 * 60 * 1000;
    this.batchSize = options.batchSize ?? 50;
  }

  /** Run one full cross-tenant sweep. Safe to call concurrently — overlapping
   *  invocations short-circuit on the in-flight flag. */
  async reconcileOnce(): Promise<ReconcileResult> {
    if (this.inFlight) {
      this.logger.debug('Stuck-agent reconciler: previous sweep still running, skipping');
      return { attempted: 0, succeeded: 0, failed: 0 };
    }
    this.inFlight = true;
    try {
      const stuck = await this.findStuck();
      return await this.refireBatch(stuck, 'global sweep');
    } finally {
      this.inFlight = false;
    }
  }

  /** PR3.2 event-driven hook — called by StuckAgentReviver on
   *  `t.<wsId>.connector.activated`. Single-workspace scope; uses superuser
   *  PG so the absence of an RLS context isn't a problem. Returns the same
   *  result shape as the global sweep. */
  async reconcileWorkspace(workspaceId: string): Promise<ReconcileResult> {
    const stuck = await this.findStuckByWorkspace(workspaceId);
    return await this.refireBatch(stuck, `workspace=${workspaceId}`);
  }

  start(): void {
    if (this.timer) return;
    void this.reconcileOnce().catch((err) =>
      this.logger.error('Stuck-agent reconciler: boot sweep failed', {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    if (this.intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.reconcileOnce().catch((err) =>
          this.logger.error('Stuck-agent reconciler: periodic sweep failed', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }, this.intervalMs);
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async refireBatch(stuck: StuckAgent[], scopeLabel: string): Promise<ReconcileResult> {
    if (stuck.length === 0) return { attempted: 0, succeeded: 0, failed: 0 };
    this.logger.info(`Stuck-agent reconciler: stuck agents found (${scopeLabel})`, { count: stuck.length });
    let succeeded = 0;
    let failed = 0;
    for (const s of stuck) {
      const ok = await this.refire(s);
      if (ok) succeeded++;
      else failed++;
    }
    this.logger.info(`Stuck-agent reconciler: sweep complete (${scopeLabel})`, {
      attempted: stuck.length, succeeded, failed,
    });
    return { attempted: stuck.length, succeeded, failed };
  }

  private async findStuck(): Promise<StuckAgent[]> {
    return await this.runStuckQuery(undefined);
  }

  private async findStuckByWorkspace(workspaceId: string): Promise<StuckAgent[]> {
    return await this.runStuckQuery(workspaceId);
  }

  private async runStuckQuery(workspaceId: string | undefined): Promise<StuckAgent[]> {
    // Cross-tenant sweep — no RLS scope (a global pass would return 0 rows under
    // FORCEd RLS without a workspaceContext). When SUPERUSER_DATABASE_URL is
    // unset, withSuperuserClient returns null and we treat this as a quiet
    // no-op (legitimate phased rollout).
    //
    // PR3.3: dropped `WHERE role = 'oracle'` — the role of the stuck agent
    // doesn't matter; the recovery path (POST _s2s/start) is identical for
    // fleet agents. This is what makes the operator's "4 active agents, only
    // 1 running" scenario auto-resolve when a connector activates.
    //
    // 2026-05-29: catch agents whose `runtime_session_id` IS set but points
    // to a `sandbox.sandbox_sessions` row that's `terminated` (or `error`,
    // or doesn't exist). This is the class the runtime-api
    // `OrphanSessionSweeper` feeds us — a runtime-api crash kills the
    // container, the sweeper marks the session terminated, and without this
    // branch the reconciler would never pick the agent up because the agent
    // row still carries the (now-dead) session id.
    //
    // INCIDENT-2026-05-29: filter out agents in soft-archived workspaces
    // (`w.is_archived=true`). D49 says ops against archived workspaces are
    // refused — runtime-api correctly returns "no NATS account on file" on
    // /start. Without this filter the reconciler racks up hundreds of
    // refire.rejected lines per sweep window for permanently-fatal agents.
    // Classify the failure class at the source instead of retrying forever.
    const rows = await withSuperuserClient(async (c) => {
      const sql = `
        SELECT
          a.id::text          AS agent_id,
          a.workspace_id::text AS workspace_id,
          a.role              AS role,
          u.id::text          AS owner_user_id,
          COALESCE(u.display_name, u.email) AS owner_display_name,
          u.email             AS owner_email,
          (a.runtime_session_id IS NOT NULL) AS has_stale_session
        FROM agent.agents a
        JOIN auth.users u ON u.id = a.owner_id
        JOIN workspace.workspaces w ON w.id = a.workspace_id
        LEFT JOIN sandbox.sandbox_sessions s ON s.id = a.runtime_session_id
        WHERE a.status = 'active'
          AND w.is_archived = false
          AND (
            a.runtime_session_id IS NULL
            OR s.id IS NULL
            OR s.status IN ('terminated', 'error')
          )
          ${workspaceId ? 'AND a.workspace_id = $2' : ''}
        ORDER BY a.created_at DESC
        LIMIT $1
      `;
      const params: unknown[] = [this.batchSize];
      if (workspaceId) params.push(workspaceId);
      const r = await c.query<{
        agent_id: string;
        workspace_id: string;
        role: string;
        owner_user_id: string;
        owner_display_name: string;
        owner_email: string | null;
        has_stale_session: boolean;
      }>(sql, params);
      return r.rows;
    });
    if (rows === null) {
      this.logger.debug('Stuck-agent reconciler: SUPERUSER_DATABASE_URL unset, skipping sweep');
      return [];
    }
    return rows.map((row) => ({
      hasStaleSession: row.has_stale_session === true,
      agentId: row.agent_id,
      workspaceId: row.workspace_id,
      role: row.role,
      ownerUserId: row.owner_user_id,
      ownerDisplayName: row.owner_display_name,
      ownerEmail: row.owner_email,
    }));
  }

  /** Clear `agent.agents.runtime_session_id` so the agents-api Start short-
   *  circuit (`if (agent.runtimeSessionId) return short-circuit`) falls
   *  through and a fresh sandbox is provisioned. Called only when the SQL
   *  detected a stale linkage (OrphanSessionSweeper marked the session
   *  terminated). Idempotent — no-op if already null. */
  private async clearStaleSession(agentId: string): Promise<void> {
    await withSuperuserClient(async (c) => {
      await c.query(
        `UPDATE agent.agents SET runtime_session_id = NULL
          WHERE id = $1::uuid AND runtime_session_id IS NOT NULL`,
        [agentId],
      );
    });
  }

  private async refire(s: StuckAgent): Promise<boolean> {
    // The agent row may carry a runtime_session_id pointing to a terminated
    // session (OrphanSessionSweeper marked it dead). agents-api's
    // StartAgentUseCase short-circuits on that field, so the start would no-op
    // and the agent would stay broken. Clear the link first so /start runs
    // its full provisioning path.
    if (s.hasStaleSession) {
      try {
        await this.clearStaleSession(s.agentId);
        this.logger.info('Stuck-agent reconciler: cleared stale session id', {
          workspaceId: s.workspaceId, agentId: s.agentId,
        });
      } catch (err) {
        this.logger.warn('reconciler.clearStaleSession failed (proceeding with start anyway)', {
          workspaceId: s.workspaceId,
          agentId: s.agentId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const baseUrl = appConfig.peers.agentsApiUrl;
    const url = `${baseUrl}/api/agents/_s2s/start`;
    const timeoutMs = liveEnv.oracleReconcileTimeoutMs();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await s2sFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentId: s.agentId,
          workspaceId: s.workspaceId,
          requestedBy: {
            userId: s.ownerUserId,
            displayName: s.ownerDisplayName,
            email: s.ownerEmail ?? undefined,
          },
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        this.logger.warn('reconciler.refire.rejected', {
          workspaceId: s.workspaceId,
          agentId: s.agentId,
          role: s.role,
          status: res.status,
          contentType: res.headers.get('content-type') ?? undefined,
          bodySnippet: redactBody(body),
        });
        // D-OBS-7 — fingerprint groups 5xx storms (any CF 502 during agents-api
        // redeploy) into ONE Sentry issue per (agentId, 5xx-vs-4xx) so the
        // reconciler sweep firing 9x in 5 min during §2.6's prod scenario
        // doesn't drown the issue list. Backoff + dead-letter is the next
        // commit (this one is the observability piece).
        captureException(new Error('reconciler.refire.rejected'), {
          tags: { layer: 'reconciler', upstream: 'agents-api', status: String(res.status) },
          fingerprint: ['reconciler-refire', s.agentId, res.status >= 500 ? '5xx' : '4xx'],
          extra: {
            workspaceId: s.workspaceId,
            agentId: s.agentId,
            role: s.role,
            status: res.status,
            contentType: res.headers.get('content-type') ?? undefined,
            bodySnippet: redactBody(body),
          },
        });
        return false;
      }
      this.logger.info('Stuck-agent reconciler: re-fire accepted', {
        workspaceId: s.workspaceId,
        agentId: s.agentId,
        role: s.role,
      });
      return true;
    } catch (err) {
      this.logger.warn('reconciler.refire.error', {
        workspaceId: s.workspaceId,
        agentId: s.agentId,
        role: s.role,
        err: err instanceof Error ? err.message : String(err),
      });
      // D-OBS-7 — network/abort path. fingerprint by error name so abort vs
      // EAI_AGAIN vs ECONNREFUSED stay separate issues; all share the
      // reconciler-refire-error root so a regression cluster surfaces.
      captureException(err instanceof Error ? err : new Error(String(err)), {
        tags: { layer: 'reconciler', upstream: 'agents-api' },
        fingerprint: ['reconciler-refire-error', err instanceof Error ? err.name : 'unknown'],
        extra: {
          workspaceId: s.workspaceId,
          agentId: s.agentId,
          role: s.role,
        },
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
