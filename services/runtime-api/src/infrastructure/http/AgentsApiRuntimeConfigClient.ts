// 🟡 INFRASTRUCTURE — HTTP client for agents-api `POST /api/agents/_s2s/runtime-config`.
//
// Idempotent reconciliation of the agent's engine + model columns to the
// values that oraclePrep.ts actually resolves at session-open. The server
// route fast-paths a no-drift call to a 0-row UPDATE (`(engine, model) IS
// DISTINCT FROM`), so calling on every Oracle spawn is safe and cheap.
//
// Failures are SWALLOWED by the caller (CreateSessionUseCase): a missed
// reconciliation only means the agents list keeps showing the seed-time
// placeholder until the next spawn. Never block sandbox boot on it.

import { createS2sFetch } from '@nomik/platform';
import { appEnv } from '../config/environment';

// The reconcile UPDATE is one SQL statement against a UUID-indexed PK; a
// short ceiling keeps a paused agents-api from queuing behind spawn.
const RECONCILE_TIMEOUT_MS = appEnv.s2s.runtimeConfigTimeoutMs;

const s2sFetch = createS2sFetch({ callerService: 'runtime-api' });

export interface AgentsApiRuntimeConfigClient {
  reconcile(input: {
    agentId: string;
    workspaceId: string;
    engine: string;
    model: string;
    /** LLM-INTEGRATION-UNIFIED — the per-agent LLM connector kind to persist into
     *  agent.persona.provider so the pin survives respawn. Omit for oracle/claude-lane. */
    provider?: string;
  }): Promise<{ changed: boolean }>;
}

export class HttpAgentsApiRuntimeConfigClient implements AgentsApiRuntimeConfigClient {
  // REQUIRED — the DI container injects appConfig.peers.agentsApiUrl. No
  // default on purpose: a hidden fallback is a second config path.
  constructor(private readonly baseUrl: string) {}

  async reconcile(input: { agentId: string; workspaceId: string; engine: string; model: string; provider?: string }): Promise<{ changed: boolean }> {
    const res = await s2sFetch(`${this.baseUrl}/api/agents/_s2s/runtime-config`, {
      method: 'POST',
      signal: AbortSignal.timeout(RECONCILE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`agents-api _s2s/runtime-config returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const body = (await res.json().catch(() => null)) as { data?: { changed?: boolean } } | null;
    return { changed: body?.data?.changed === true };
  }
}
