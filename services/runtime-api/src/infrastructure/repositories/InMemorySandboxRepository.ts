// 🟡 INFRASTRUCTURE LAYER - In-Memory Sandbox Repository (Development Implementation)

import { Sandbox, SandboxId } from '../../domain/entities/Sandbox';
import { SandboxRepository } from '../../domain/repositories/SandboxRepository';
import { createLogger } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'InMemorySandboxRepository' });

export class InMemorySandboxRepository implements SandboxRepository {
  private sandboxes: Map<string, Sandbox> = new Map();

  async save(sandbox: Sandbox): Promise<void> {
    this.sandboxes.set(sandbox.id.value, sandbox);
    logger.debug('sandbox.saved', { sandboxId: sandbox.id.value });
  }

  async findById(id: SandboxId): Promise<Sandbox | null> {
    const sandbox = this.sandboxes.get(id.value);
    logger.debug('sandbox.lookup', { sandboxId: id.value, found: !!sandbox });
    return sandbox || null;
  }

  async update(sandbox: Sandbox): Promise<void> {
    if (!this.sandboxes.has(sandbox.id.value)) {
      throw new Error(`Sandbox ${sandbox.id.value} not found`);
    }
    this.sandboxes.set(sandbox.id.value, sandbox);
    logger.debug('sandbox.updated', { sandboxId: sandbox.id.value });
  }

  async delete(id: SandboxId): Promise<void> {
    const deleted = this.sandboxes.delete(id.value);
    if (!deleted) {
      throw new Error(`Sandbox ${id.value} not found`);
    }
    logger.debug('sandbox.deleted', { sandboxId: id.value });
  }

  async findByAgentId(agentId: string): Promise<Sandbox[]> {
    const sandboxes = Array.from(this.sandboxes.values()).filter(s => s.agentId === agentId);
    logger.debug('sandbox.find_by_agent', { agentId, count: sandboxes.length });
    return sandboxes;
  }

  async findRunning(): Promise<Sandbox[]> {
    const runningSandboxes = Array.from(this.sandboxes.values()).filter(s => s.isRunning);
    logger.debug('sandbox.find_running', { count: runningSandboxes.length });
    return runningSandboxes;
  }

  async findByStatus(status: string): Promise<Sandbox[]> {
    const sandboxes = Array.from(this.sandboxes.values()).filter(s => s.status === status);
    return sandboxes;
  }

  async findAll(): Promise<Sandbox[]> {
    return Array.from(this.sandboxes.values());
  }

  async deleteByAgentId(agentId: string): Promise<void> {
    const sandboxes = await this.findByAgentId(agentId);
    for (const sandbox of sandboxes) {
      await this.delete(sandbox.id);
    }
  }

  async countByStatus(): Promise<Map<string, number>> {
    const statusMap = new Map<string, number>();
    for (const sandbox of this.sandboxes.values()) {
      const count = statusMap.get(sandbox.status) || 0;
      statusMap.set(sandbox.status, count + 1);
    }
    return statusMap;
  }

  async findUnhealthySandboxes(): Promise<Sandbox[]> {
    // For now, consider stopped or destroyed sandboxes as potentially unhealthy
    return Array.from(this.sandboxes.values()).filter(s =>
      s.status === 'stopped' || s.status === 'destroyed'
    );
  }

  async findStaleContainers(olderThanMinutes: number): Promise<Sandbox[]> {
    const now = new Date();
    const cutoffTime = new Date(now.getTime() - (olderThanMinutes * 60 * 1000));
    return Array.from(this.sandboxes.values()).filter(s =>
      s.createdAt < cutoffTime
    );
  }

  // Development helper
  getStats() {
    return {
      totalSandboxes: this.sandboxes.size,
      sandboxIds: Array.from(this.sandboxes.keys())
    };
  }
}