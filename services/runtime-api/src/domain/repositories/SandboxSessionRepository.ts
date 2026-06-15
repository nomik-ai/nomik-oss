// 🔵 DOMAIN LAYER - Sandbox Session Repository Interface

import { SandboxSession, SandboxSessionId, SessionStatus } from '../entities/SandboxSession';

export interface SandboxSessionRepository {
  // Core CRUD operations
  save(session: SandboxSession): Promise<void>;
  findById(id: SandboxSessionId): Promise<SandboxSession | null>;
  update(session: SandboxSession): Promise<void>;
  delete(id: SandboxSessionId): Promise<void>;

  // Query operations
  //
  // ⚠️ CROSS-WORKSPACE methods — `findAll` / `findActiveSessions` / `findByStatus`
  // span EVERY workspace. They are RLS-trusting: they carry no `workspace_id`
  // predicate and rely on Postgres FORCE RLS to scope the result. But runtime-api
  // connects as a BYPASSRLS superuser (`nomik`), so RLS is INERT — these return
  // all tenants' rows regardless of the request's `app.current_workspace` GUC.
  // (INCIDENT-2026-05-29-CROSS-WORKSPACE-AGENT-LEAK.md — root cause.) Call them
  // ONLY from non-tenant background paths (sweepers, boot hydration). Every
  // REQUEST-CONTEXT caller MUST use the `…ByWorkspace` variants below, which
  // enforce the tenant boundary IN THE QUERY (defense-in-depth, not RLS-only).
  findAll(limit?: number, offset?: number): Promise<SandboxSession[]>;
  findByWorkspace(workspaceId: string, limit?: number, offset?: number): Promise<SandboxSession[]>;
  findByAgentId(agentId: string): Promise<SandboxSession[]>;
  findActiveByAgentId(agentId: string): Promise<SandboxSession[]>;
  findBySandboxId(sandboxId: string): Promise<SandboxSession[]>;
  findByStatus(status: SessionStatus): Promise<SandboxSession[]>;
  findActiveSessions(): Promise<SandboxSession[]>;
  findActiveByWorkspace(workspaceId: string): Promise<SandboxSession[]>;
  findStaleSessions(maxIdleMinutes: number): Promise<SandboxSession[]>;

  // Business queries
  countActiveSessionsByAgent(agentId: string): Promise<number>;
  findSessionsWithConnections(): Promise<SandboxSession[]>;
  // WS1 Phase 2.2 — boot hydration for AGENT_WORKSPACE_RESOLVER: the latest non-null workspace_id
  // per agent (the workspace its files live under).
  findAgentWorkspaceLinks(): Promise<Array<{ agentId: string; workspaceId: string }>>;

  // Cleanup operations
  deleteByAgentId(agentId: string): Promise<void>;
  deleteBySandboxId(sandboxId: string): Promise<void>;
  deleteStaleSessions(maxIdleMinutes: number): Promise<number>;
}