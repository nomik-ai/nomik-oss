// 🟡 INFRASTRUCTURE LAYER — best-effort Oracle (Oracle persona) sandbox auto-start at
// workspace-create.
//
// Per operator: workspaces ship with a default Oracle/Oracle agent (seeded by OracleSeeder) — but
// seeding only inserts the PG metadata row. To make the Oracle actually appear "online" + respond
// to chat, its sandbox session has to be started (Docker container + NATS heartbeat). Without
// this, every new workspace has a Nomik that's permanently "stopped" until the operator manually
// clicks Start.
//
// Design: fire-and-forget. The workspace-create response returns immediately;
// this helper kicks off the start in the background. The Nomik appears in
// the agent roster in 'pending'/'connecting' status (per the existing
// AgentLiveStatus state machine) until the first heartbeat lands. Failures
// (Docker down, runtime-api 503, NATS unreachable) log a warning — the
// operator can manually retry via the UI. Per the existing best-effort
// pattern around #general writes (`WorkspaceGeneralChannel`).
//
// Auth: forwards the caller's user JWT (the workspace owner who just created
// it) to agents-api. They're guaranteed to be a member of the workspace
// (CreateWorkspaceUseCase inserts the workspace_members owner row + the
// agents-api mirror trigger for the Oracle), so the standard member-role
// gate on `/v1/agents/:id/start` admits the call.
//
// Alternative considered: s2s token via mintServiceToken. Heavier (new
// `/api/agents/_s2s/start` endpoint in agents-api) for no UX benefit — the
// owner's user JWT is right there in the request that triggered the
// workspace-create.

import type { Logger } from 'winston';
import { redactBody, captureException } from '@nomik/platform';
import { liveEnv } from '../config/environment';
import appConfig from '@config/environment';

// The agents-api base URL comes from appConfig.peers.agentsApiUrl — a SNAPSHOT
// taken when the config module first loads (CONFIG-SYSTEM), so test harnesses
// must export AGENTS_API_URL BEFORE requiring this module and keep one stub
// port for the whole process. The start-call timeout stays live per-call:
// ORACLE_AUTOSTART_TIMEOUT_MS (via liveEnv) overrides the 30s default for
// tests that need to exercise the abort path within a few ms.

export class OracleAutoStart {
  constructor(private readonly logger: Logger) {}

  /** Kick off the Oracle sandbox start in the background.
   *
   *  Fire-and-forget — returns immediately. The HTTP call happens in a
   *  setImmediate so a slow agents-api / runtime-api / Docker can't block the
   *  workspace-create response. Errors are logged at warn-level; the agent's
   *  status in PG reflects the actual lifecycle (status='stopped' if the start
   *  call never lands, 'active' once the runtime session links). */
  start(input: {
    workspaceId: string;
    oracleAgentId: string;
    /** Bearer header (`Authorization: Bearer …`). Used by callers that still
     *  arrive with a JWT in the request header (e.g. server-to-server). */
    userAuthorizationHeader?: string;
    /** Raw Cookie header (`aw_at=…; aw_rt=…`). Set under BFF (topology B2) where the browser
     *  holds the session in HttpOnly cookies and never sends an Authorization header.
     *  OracleAutoStart needs at least ONE of these to authenticate against agents-api. */
    userCookieHeader?: string;
  }): void {
    setImmediate(() => {
      void this.startAsync(input);
    });
  }

  /** Test seam: same body as `start`'s setImmediate handler, but returns a
   *  promise the caller can await. Production code paths should call `start`. */
  async startAsync(input: {
    workspaceId: string;
    oracleAgentId: string;
    userAuthorizationHeader?: string;
    userCookieHeader?: string;
  }): Promise<void> {
    const baseUrl = appConfig.peers.agentsApiUrl;
    const url = `${baseUrl}/v1/agents/${encodeURIComponent(input.oracleAgentId)}/start`;
    const timeoutMs = liveEnv.oracleAutostartTimeoutMs();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...(input.userAuthorizationHeader
            ? { Authorization: input.userAuthorizationHeader }
            : {}),
          ...(input.userCookieHeader ? { Cookie: input.userCookieHeader } : {}),
          'X-Workspace-Id': input.workspaceId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        this.logger.warn('oracle.autostart.rejected', {
          workspaceId: input.workspaceId,
          oracleAgentId: input.oracleAgentId,
          status: res.status,
          contentType: res.headers.get('content-type') ?? undefined,
          bodySnippet: redactBody(body),
        });
        // D-OBS-22 — fingerprint groups 5xx storms (any CF 502) into ONE issue
        // per (upstream, 5xx-vs-4xx). Closes the §2.5 problem: every redeploy
        // of agents-api during workspace-create made Nomik auto-start log a
        // CF 502 HTML body; without this, Sentry just sees a wall of warns.
        captureException(new Error('oracle.autostart.upstream_rejected'), {
          tags: { layer: 'oracle.autostart', upstream: 'agents-api', status: String(res.status) },
          fingerprint: ['oracle-autostart', res.status >= 500 ? '5xx' : '4xx'],
          extra: {
            workspaceId: input.workspaceId,
            oracleAgentId: input.oracleAgentId,
            status: res.status,
            contentType: res.headers.get('content-type') ?? undefined,
            bodySnippet: redactBody(body),
          },
        });
        return;
      }
      this.logger.info('oracle.autostart.accepted', {
        workspaceId: input.workspaceId,
        oracleAgentId: input.oracleAgentId,
      });
    } catch (err) {
      this.logger.warn('oracle.autostart.error', {
        workspaceId: input.workspaceId,
        oracleAgentId: input.oracleAgentId,
        err: err instanceof Error ? err.message : String(err),
      });
      // D-OBS-22 — network/abort path. Same fingerprint-by-error-name shape
      // as the reconciler so abort vs DNS vs EBADHOST stay separate clusters.
      captureException(err instanceof Error ? err : new Error(String(err)), {
        tags: { layer: 'oracle.autostart', upstream: 'agents-api' },
        fingerprint: ['oracle-autostart-error', err instanceof Error ? err.name : 'unknown'],
        extra: {
          workspaceId: input.workspaceId,
          oracleAgentId: input.oracleAgentId,
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
