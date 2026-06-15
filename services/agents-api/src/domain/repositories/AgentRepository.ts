// 🔵 DOMAIN LAYER - AgentRepository Interface (NO IMPLEMENTATION)
//
// WS-ISO: all reads/writes run under the request's workspace RLS context — methods
// take no owner/workspace args, the active workspace IS the scope.

import { Agent, AgentId } from '@domain/entities/Agent';

export interface PaginationOptions {
  readonly offset: number;
  readonly limit: number;
}

export interface AgentFilters {
  readonly type?: string;
  readonly status?: string;
  readonly priority?: string;
  readonly tags?: string[];
  readonly search?: string;
}

export interface PaginatedResult<T> {
  readonly items: T[];
  readonly total: number;
}

export interface AgentRepository {
  create(agent: Agent): Promise<Agent>;
  findById(id: AgentId): Promise<Agent | null>;
  listInWorkspace(options?: PaginationOptions): Promise<PaginatedResult<Agent>>;
  listInWorkspaceWithFilters(
    filters: AgentFilters,
    options?: PaginationOptions
  ): Promise<PaginatedResult<Agent>>;
  update(agent: Agent): Promise<Agent>;
  /** Idempotent reconciliation of the engine + model columns. Runtime-api
   *  calls this on Oracle session spawn so the row reflects what the worker
   *  actually runs (the env-driven NOMIK_ORACLE_* resolution) instead of the
   *  seed-time placeholder. Returns true when a row was changed, false when
   *  the values already matched (no UPDATE issued).
   *
   *  LLM-INTEGRATION-UNIFIED — `provider` (the LLM connector kind a fleet agent
   *  is pinned to) is additionally persisted into `agent.persona.provider` (JSONB)
   *  when non-empty, so the per-agent pin survives respawn (StartAgentUseCase reads
   *  agent.persona to build the spawn). Omitted/empty leaves persona untouched. */
  reconcileRuntimeIdentity(id: AgentId, engine: string, model: string, provider?: string): Promise<boolean>;
  /** next-UX P4 frame 22 (A3) — resolve an external agent's brain endpoint via the
   *  agent.external_binding_endpoint SECDEF (mig 031). Returns the binding's endpoint_url IFF it is
   *  `active` + belongs to `workspaceId`, else null (a revoked/cross-workspace/absent binding → null,
   *  so the start path fails closed). Used by StartAgentUseCase to pass EXTERNAL_AGENT_URL to runtime-api. */
  resolveExternalEndpoint(bindingId: string, workspaceId: string): Promise<string | null>;
  delete(id: AgentId): Promise<boolean>;
}
