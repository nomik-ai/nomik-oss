// 🟡 INFRASTRUCTURE LAYER - In-Memory Sandbox Session Repository (Testing Implementation)

import { SandboxSession, SandboxSessionId, SessionStatus } from '../../domain/entities/SandboxSession';
import { SandboxSessionRepository } from '../../domain/repositories/SandboxSessionRepository';

export class InMemorySandboxSessionRepository implements SandboxSessionRepository {
  private sessions: Map<string, SandboxSession> = new Map();

  async save(session: SandboxSession): Promise<void> {
    this.sessions.set(session.id.value, session);
  }

  async findById(id: SandboxSessionId): Promise<SandboxSession | null> {
    return this.sessions.get(id.value) || null;
  }

  async update(session: SandboxSession): Promise<void> {
    if (!this.sessions.has(session.id.value)) {
      throw new Error(`Session ${session.id.value} not found for update`);
    }
    this.sessions.set(session.id.value, session);
  }

  async delete(id: SandboxSessionId): Promise<void> {
    this.sessions.delete(id.value);
  }

  async findByAgentId(agentId: string): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.agentId === agentId);
  }

  async findBySandboxId(sandboxId: string): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.sandboxId === sandboxId);
  }

  async findByStatus(status: SessionStatus): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.status === status);
  }

  async findActiveSessions(): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.isActive);
  }

  async findStaleSessions(maxIdleMinutes: number): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.isExpired(maxIdleMinutes));
  }

  async countActiveSessionsByAgent(agentId: string): Promise<number> {
    return Array.from(this.sessions.values())
      .filter(s => s.agentId === agentId && s.isActive).length;
  }

  async findSessionsWithConnections(): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.connectionCount > 0);
  }

  async findAgentWorkspaceLinks(): Promise<Array<{ agentId: string; workspaceId: string }>> {
    const latest = new Map<string, { workspaceId: string; createdAt: number }>();
    for (const s of this.sessions.values()) {
      if (!s.workspaceId || !s.agentId) continue;
      const at = s.createdAt instanceof Date ? s.createdAt.getTime() : 0;
      const prev = latest.get(s.agentId);
      if (!prev || at >= prev.createdAt) latest.set(s.agentId, { workspaceId: s.workspaceId, createdAt: at });
    }
    return Array.from(latest.entries()).map(([agentId, v]) => ({ agentId, workspaceId: v.workspaceId }));
  }

  async deleteByAgentId(agentId: string): Promise<void> {
    const toDelete = await this.findByAgentId(agentId);
    toDelete.forEach(s => this.sessions.delete(s.id.value));
  }

  async deleteBySandboxId(sandboxId: string): Promise<void> {
    const toDelete = await this.findBySandboxId(sandboxId);
    toDelete.forEach(s => this.sessions.delete(s.id.value));
  }

  async deleteStaleSessions(maxIdleMinutes: number): Promise<number> {
    const staleSessions = await this.findStaleSessions(maxIdleMinutes);
    staleSessions.forEach(s => this.sessions.delete(s.id.value));
    return staleSessions.length;
  }

  async findAll(limit?: number, offset?: number): Promise<SandboxSession[]> {
    const allSessions = Array.from(this.sessions.values());
    const start = offset || 0;
    const end = limit ? start + limit : undefined;
    return allSessions.slice(start, end);
  }

  async findActiveByAgentId(agentId: string): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values())
      .filter(s => s.agentId === agentId && s.isActive);
  }

  async findByWorkspace(workspaceId: string, limit?: number, offset?: number): Promise<SandboxSession[]> {
    const scoped = Array.from(this.sessions.values()).filter(s => s.workspaceId === workspaceId);
    const start = offset || 0;
    const end = limit ? start + limit : undefined;
    return scoped.slice(start, end);
  }

  async findActiveByWorkspace(workspaceId: string): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values())
      .filter(s => s.workspaceId === workspaceId && s.isActive);
  }

  // Additional utility methods for testing
  async clear(): Promise<void> {
    this.sessions.clear();
  }

  async count(): Promise<number> {
    return this.sessions.size;
  }

  async getAllSessions(): Promise<SandboxSession[]> {
    return Array.from(this.sessions.values());
  }
}