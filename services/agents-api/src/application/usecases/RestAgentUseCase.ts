// 🟢 APPLICATION LAYER — next-UX P4 (frame 33, gap 3.1). Rest = the standby pair's "park": flips
// the agent to `resting` without releasing its identity or container, so the worker quiesces and a
// later wake() re-links cheaply. Pure metadata transition (no runtime teardown — that's stop/retire);
// RLS + the route gate handle access (a cross-tenant id resolves to null → NotFound).

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId } from '@domain/entities/Agent';
import { AgentNotFoundError } from './AgentErrors';
import type { Logger } from 'winston';

export interface RestAgentRequest {
  readonly agentId: AgentId;
  readonly ownerId: UserId;
}

export class RestAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly logger: Logger,
  ) {}

  async execute(req: RestAgentRequest): Promise<Agent> {
    const agent = await this.agentRepository.findById(req.agentId);
    if (!agent) throw new AgentNotFoundError(req.agentId);
    agent.rest();
    const updated = await this.agentRepository.update(agent);
    this.logger.info('Agent rested (standby)', { agentId: agent.id });
    return updated;
  }
}
