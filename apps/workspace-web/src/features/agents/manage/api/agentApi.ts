import { agentApiClient, runtimeApiClient } from '@/shared/api/client'
import type { Agent, CreateAgentRequest, UpdateAgentRequest } from '@/shared/types/agent'

// AGENT-RUNTIME-IMAGE-VERSIONING.md §9.2 — minimal read-shape for the runtime
// build chip on the console-web AgentDetail page. The full AgentProfile is
// agents-api unaware; this hits runtime-api directly (same client used by
// pause/wake below) and picks out the `runtime` slice.
export interface ImageIdentity {
  semver: string
  gitSha: string
  builtAt: string
  digest: string
  ref: string
}
export interface AgentRuntimeSnapshot {
  containerStatus?: string
  image?: ImageIdentity
  latestImage?: ImageIdentity
  isLatest?: boolean
}

// agents-api mounts routes at /api/agents and wraps payloads as { success, data, metadata }.
// X-Workspace-Id is auto-injected by the agentApiClient interceptor (see
// shared/api/client.ts) — the interceptor rejects loudly if no workspace is
// active, so every method here can stay header-free.
export const agentApi = {
  getAll: async (): Promise<Agent[]> => {
    const response = await agentApiClient.get('/api/agents')
    return response.data.data.agents
  },

  getById: async (id: string): Promise<Agent> => {
    const response = await agentApiClient.get(`/api/agents/${id}`)
    return response.data.data
  },

  // POST /api/agents returns `{ agents: Agent[] }` for both shapes:
  //  - direct create → 1-item array
  //  - template create (squad) → N-item array
  // Callers that always create a single agent can read `result[0]`; the
  // gallery / onboarding wizards read the whole array.
  create: async (agent: CreateAgentRequest): Promise<Agent[]> => {
    const response = await agentApiClient.post('/api/agents', agent)
    return response.data.data.agents
  },

  update: async (id: string, agent: UpdateAgentRequest): Promise<Agent> => {
    const response = await agentApiClient.put(`/api/agents/${id}`, agent)
    return response.data.data
  },

  delete: async (id: string): Promise<void> => {
    await agentApiClient.delete(`/api/agents/${id}`)
  },

  // start/stop are status transitions (active/stopped) in the control plane.
  start: async (id: string): Promise<Agent> => {
    const response = await agentApiClient.post(`/api/agents/${id}/start`)
    return response.data.data
  },

  stop: async (id: string): Promise<Agent> => {
    const response = await agentApiClient.post(`/api/agents/${id}/stop`)
    return response.data.data
  },

  // Pause = put the worker into standby (sleep): container stays running, worker stops accepting
  // turns until woken. Distinct from `stop` (kills the container) and from `cancel` (interrupts the
  // current turn). Pure runtime state — no metadata change, no agents-api round-trip — so we go
  // straight to runtime-api (same pattern as the in-trace Cancel button).
  pause: async (id: string): Promise<void> => {
    await runtimeApiClient.post(`/api/sandbox/agents/${id}/standby`)
  },

  // Wake from standby (instant; no container restart). The next operator message would also wake
  // the agent automatically, but exposing it as an explicit button keeps the Pause↔Resume pair
  // symmetric and lets operators rouse an idle agent without sending a message.
  wake: async (id: string): Promise<void> => {
    await runtimeApiClient.post(`/api/sandbox/agents/${id}/wake`)
  },

  // Switch the agent's LLM provider/engine: graceful make-before-break recreate
  // on the new (engine, model) lane. runtime-api reconciles agents.{engine,model}
  // back to the row after the new session boots (same path as pause/wake above).
  // `provider` (the LLM connector kind) is the per-agent pin — runtime resolves
  // THAT binding's key + baseURL so the agent can run on any of the top-20
  // providers / a custom endpoint (LLM-INTEGRATION-UNIFIED). Forwarded as the
  // canonical pin; the runtime persists it (persona.provider) so it survives
  // respawns. Optional + back-compatible — omitting it keeps the (engine,model)
  // heuristic for the original claude-lane providers.
  recreate: async (id: string, opts: { engine: string; model: string; provider?: string; modelMode?: 'auto' | 'eco' | 'fixed' }): Promise<void> => {
    await runtimeApiClient.post(`/api/sandbox/agents/${id}/recreate`, {
      engine: opts.engine,
      model: opts.model,
      ...(opts.provider ? { provider: opts.provider } : {}),
      // 🧭 AUTO MODEL ROUTING — set the routing strategy (auto/eco/fixed) for this agent on recreate.
      ...(opts.modelMode ? { modelMode: opts.modelMode } : {}),
      strategy: 'make-before-break',
    })
  },

  // Domain lifecycle transitions (agents-api, persisted on agent.agents) — the
  // standby/decommission pair that complements start/stop. Kept under a nested
  // namespace so `lifecycle.wake` (resting → active, control-plane) stays clearly
  // distinct from `wake` above (rouse a runtime standby worker, no metadata).
  // Each returns the updated agent. retire is admin-gated server-side (403 for a
  // non-admin); the UI also hides it for non-admins.
  lifecycle: {
    rest: async (id: string): Promise<Agent> => {
      const response = await agentApiClient.post(`/api/agents/${id}/rest`)
      return response.data.data
    },
    wake: async (id: string): Promise<Agent> => {
      const response = await agentApiClient.post(`/api/agents/${id}/wake`)
      return response.data.data
    },
    retire: async (id: string): Promise<Agent> => {
      const response = await agentApiClient.post(`/api/agents/${id}/retire`)
      return response.data.data
    },
  },

  // Runtime snapshot: container status + image identity + drift flag. Routed THROUGH
  // agents-api (workspace-scoped + RLS-checked) — agents-api proxies to runtime-api
  // s2s. Null when the agent has no live container (paused/stopped) — the chip
  // then renders nothing.
  getRuntimeSnapshot: async (id: string): Promise<AgentRuntimeSnapshot | null> => {
    try {
      const response = await agentApiClient.get(`/api/agents/${id}/runtime`)
      const runtime = response.data?.data?.runtime
      return runtime ?? null
    } catch {
      return null
    }
  },
}
