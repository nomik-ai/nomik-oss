// 🟢 APPLICATION LAYER - Stop Agent Use Case (WS1 Phase 3)
// Terminates the agent's live runtime session (best-effort) and clears the link, then marks the
// agent stopped. Terminate is best-effort so a stuck/already-gone container can't strand the control
// plane in a non-stoppable state; the runtime DELETE is itself idempotent (404 tolerated).

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId } from '@domain/entities/Agent';
import { RuntimeApiClient } from '@infrastructure/http/RuntimeApiClient';
import { AgentNotFoundError } from './AgentErrors';
import type { Logger } from 'winston';

export interface StopAgentRequest {
  readonly agentId: AgentId;
  readonly ownerId: UserId;
}

export class StopAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly runtimeApi: RuntimeApiClient,
    private readonly logger: Logger
  ) {}

  async execute(req: StopAgentRequest): Promise<Agent> {
    // RLS + API gate handle access — cross-tenant id => null => NotFound.
    const agent = await this.agentRepository.findById(req.agentId);
    if (!agent) throw new AgentNotFoundError(req.agentId);

    // Stop EVERY active sandbox session for this agent — NOT just `agent.runtimeSessionId`. Sessions
    // created via the runtime-api direct path (`agentctl`, ad-hoc creates) never populate that field
    // here, so the prior linked-only terminate silently no-op'd and the container kept running — that's
    // the "Stop button doesn't stop the container" bug. Idempotent + best-effort: a runtime-api failure
    // must not strand the control plane non-stoppable.
    try {
      const result = await this.runtimeApi.terminateAllSessionsForAgent(agent.id);
      this.logger.info('Agent stop — runtime sessions terminated', { agentId: agent.id, count: result.count, terminated: result.terminated });
    } catch (error: any) {
      this.logger.warn('Failed to terminate runtime sessions on stop (marking stopped anyway)', {
        agentId: agent.id,
        error: error?.message,
      });
    }

    agent.stop();
    agent.clearRuntimeSession();
    const updated = await this.agentRepository.update(agent);
    this.logger.info('Agent stopped — runtime session released', { agentId: agent.id });
    return updated;
  }
}
