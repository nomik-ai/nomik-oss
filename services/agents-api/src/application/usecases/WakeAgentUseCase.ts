// 🟢 APPLICATION LAYER — next-UX P4 (frame 33, gap 3.1). Wake = the standby pair's "resume": brings
// a resting agent back to `active` so a freshly-provisioned session can re-link. Refuses to wake an
// agent stuck in `error` (the domain throws) — that needs a recreate, not a wake. Pure metadata
// transition; RLS + the route gate handle access.

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId } from '@domain/entities/Agent';
import { AgentNotFoundError } from './AgentErrors';
import type { Logger } from 'winston';

export interface WakeAgentRequest {
  readonly agentId: AgentId;
  readonly ownerId: UserId;
}

export class WakeAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly logger: Logger,
  ) {}

  async execute(req: WakeAgentRequest): Promise<Agent> {
    const agent = await this.agentRepository.findById(req.agentId);
    if (!agent) throw new AgentNotFoundError(req.agentId);
    agent.wake(); // throws on 'error' state — surfaced as a transition error by the controller
    const updated = await this.agentRepository.update(agent);
    this.logger.info('Agent woken (active)', { agentId: agent.id });
    return updated;
  }
}
