// 🟡 INFRASTRUCTURE LAYER — HTTP client for the agents-api Oracle fleet-management
// s2s routes (`POST /api/agents/_s2s/{profile,lifecycle-state,delete}`, all pinned
// to caller `runtime-api`). Mirrors AgentsApiHireHttpClient: token mint + X-Request-Id
// forwarding happen inside createS2sFetch; the caller stays focused on route + body.
//
// agents-api owns the agent schema, so the durable column/persona writes + the row
// drop happen there under the workspace's RLS context. runtime-api drives the
// sandbox teardown (forgetAgent) + the persona hot-reload around these calls — see
// AgentMessagingAppService.{deleteAgentFully,updateAgentProfile,setLifecycleState}.

import { createS2sFetch } from '@nomik/platform';
import { appEnv } from '../config/environment';

// Profile/lifecycle/delete are metadata mutations — far lighter than hire's
// session-create chain. Bounded so a hung peer can't wedge the Oracle's turn.
const ADMIN_TIMEOUT_MS = appEnv.s2s.adminTimeoutMs;

const s2sFetch = createS2sFetch({ callerService: 'runtime-api' });

export interface AgentProfilePatch {
  agentId: string;
  workspaceId: string;
  name?: string;
  role?: string;
  reason?: string;
  /** The Oracle agent id that initiated the edit — recorded in the persona audit log. */
  actorAgentId?: string;
}

export interface AgentLifecycleChange {
  agentId: string;
  workspaceId: string;
  action: 'stop' | 'start' | 'standby' | 'wake';
  /** Required for `start` (re-provision audit + ALS-scoped messaging). */
  requestedBy?: { userId: string; displayName: string; email?: string };
}

export interface AgentPublicProfile {
  id: string;
  name: string;
  role: string | null;
  persona?: unknown;
  status?: string;
}

export class AgentsApiAdminHttpClient {
  // REQUIRED — the DI container injects appConfig.peers.agentsApiUrl. No
  // default on purpose: a hidden fallback (env or literal) is a second config
  // path that can silently diverge from the validated config.
  constructor(private readonly baseUrl: string) {}

  private async post(path: string, body: unknown): Promise<unknown> {
    const res = await s2sFetch(`${this.baseUrl}/api/agents/_s2s/${path}`, {
      method: 'POST',
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Surface the agents-api machine code/message so the MCP can render a fact,
      // not a generic failure. 4xx (validation / 404) and 5xx both throw here;
      // the controller maps them to a status for the agent.
      throw new Error(`agents-api _s2s/${path} ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json().catch(() => null)) as { data?: unknown } | null;
    return json?.data;
  }

  /** Rename (name) / retitle (role) — updates the durable columns + persona JSONB. */
  async updateProfile(p: AgentProfilePatch): Promise<AgentPublicProfile> {
    const data = (await this.post('profile', {
      agentId: p.agentId,
      workspaceId: p.workspaceId,
      ...(p.name !== undefined ? { name: p.name } : {}),
      ...(p.role !== undefined ? { role: p.role } : {}),
      ...(p.reason ? { reason: p.reason } : {}),
      ...(p.actorAgentId ? { actorAgentId: p.actorAgentId } : {}),
    })) as { agent?: AgentPublicProfile } | undefined;
    if (!data?.agent) throw new Error('agents-api _s2s/profile response missing data.agent');
    return data.agent;
  }

  /** stop | start | standby | wake at the data level (status column + session). */
  async lifecycleState(p: AgentLifecycleChange): Promise<{ status: string }> {
    const data = (await this.post('lifecycle-state', {
      agentId: p.agentId,
      workspaceId: p.workspaceId,
      action: p.action,
      ...(p.requestedBy ? { requestedBy: p.requestedBy } : {}),
    })) as { status?: string } | undefined;
    return { status: data?.status ?? 'unknown' };
  }

  /** Drop the durable agents-api row (runtime teardown already done by forgetAgent). */
  async deleteRow(p: { agentId: string; workspaceId: string }): Promise<void> {
    await this.post('delete', { agentId: p.agentId, workspaceId: p.workspaceId });
  }
}
