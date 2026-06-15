// 🔵 DOMAIN LAYER - Repository Interface (No Implementation Details)

import { Sandbox, SandboxId } from '../entities/Sandbox';

export interface SandboxRepository {
  // Create operations
  save(sandbox: Sandbox): Promise<void>;

  // Read operations
  findById(id: SandboxId): Promise<Sandbox | null>;
  findByAgentId(agentId: string): Promise<Sandbox[]>;
  findByStatus(status: string): Promise<Sandbox[]>;
  findAll(): Promise<Sandbox[]>;

  // Update operations
  update(sandbox: Sandbox): Promise<void>;

  // Delete operations
  delete(id: SandboxId): Promise<void>;
  deleteByAgentId(agentId: string): Promise<void>;

  // Query operations for metrics and monitoring
  countByStatus(): Promise<Map<string, number>>;
  findUnhealthySandboxes(): Promise<Sandbox[]>;
  findStaleContainers(olderThanMinutes: number): Promise<Sandbox[]>;
}