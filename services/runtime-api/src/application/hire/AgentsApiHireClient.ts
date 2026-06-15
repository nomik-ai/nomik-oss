// 🟢 APPLICATION LAYER — AgentsApiHireClient port.
//
// Wraps the S2S call to agents-api `POST /api/agents/_s2s/hire`. Returns a
// structured result so the use case can transition the HireRequest aggregate
// to ACTIVE (runtimeSessionId set) or BLOCKED_FLEET_DORMANT (agent row
// created, no session — workspace has no active LLM connector).
//
// Implementation lives in infrastructure (HttpAgentsApiHireClient). The
// use case treats network/auth failures as FAILED transitions.

export interface AgentsApiHireRequest {
  readonly workspaceId: string;
  readonly role: string;
  readonly expertise: readonly string[];
  readonly requestedBy: {
    readonly userId: string;
    readonly displayName: string;
  };
}

export interface AgentsApiHireResult {
  readonly agentId: string;
  readonly runtimeSessionId: string | null;
}

export interface AgentsApiHireClient {
  hire(request: AgentsApiHireRequest): Promise<AgentsApiHireResult>;
}
