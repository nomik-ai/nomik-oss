// 🟡 INFRASTRUCTURE LAYER — HTTP client for agents-api `POST /api/agents/_s2s/hire`.
//
// Replaces the inline `callAgentsApiHire` in NatsAgentMessagingGateway. The
// adapter returns a structured AgentsApiHireResult so the use case can decide
// the next state (ACTIVE vs BLOCKED_FLEET_DORMANT vs FAILED). 4xx/5xx errors
// are thrown — the use case catches them and transitions to FAILED.

import { createS2sFetch } from '@nomik/platform';
import { appEnv } from '../config/environment';

import {
  AgentsApiHireClient,
  AgentsApiHireRequest,
  AgentsApiHireResult,
} from '../../application/hire/AgentsApiHireClient';

// Hire triggers a session-create chain in agents-api → runtime-api, so it's
// heavier than a metadata read; generous but bounded so a hung peer can't wedge
// the hire flow forever. Tunable via S2S_HIRE_TIMEOUT_MS.
const HIRE_TIMEOUT_MS = appEnv.s2s.hireTimeoutMs;

// P3.1 — closes the P1.6 deferred migration. Token mint + inbound
// X-Request-Id forwarding happen inside the helper; the caller stays focused
// on the route + body shape.
const s2sFetch = createS2sFetch({ callerService: 'runtime-api' });

interface HireResponseBody {
  data?: {
    created?: {
      id?: string;
      runtimeSessionId?: string | null;
    };
  };
}

export class AgentsApiHireHttpClient implements AgentsApiHireClient {
  // REQUIRED — the DI container injects appConfig.peers.agentsApiUrl. No
  // default on purpose: a hidden fallback is a second config path.
  constructor(private readonly baseUrl: string) {}

  async hire(request: AgentsApiHireRequest): Promise<AgentsApiHireResult> {
    const url = `${this.baseUrl}/api/agents/_s2s/hire`;
    const res = await s2sFetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(HIRE_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workspaceId: request.workspaceId,
        role: request.role,
        expertise: [...request.expertise],
        requestedBy: {
          userId: request.requestedBy.userId,
          displayName: request.requestedBy.displayName,
        },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`agents-api _s2s/hire returned ${res.status}: ${body.slice(0, 200)}`);
    }
    const body = (await res.json().catch(() => null)) as HireResponseBody | null;
    const created = body?.data?.created;
    if (!created?.id) {
      throw new Error('agents-api _s2s/hire response missing data.created.id');
    }
    return {
      agentId: created.id,
      runtimeSessionId: created.runtimeSessionId ?? null,
    };
  }
}
