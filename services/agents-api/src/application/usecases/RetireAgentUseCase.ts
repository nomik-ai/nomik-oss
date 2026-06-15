// 🟢 APPLICATION LAYER — next-UX P4 (frame 33, gap 3.1). Retire = decommission: terminate every live
// runtime session (best-effort + idempotent, like stop — a stuck container must not strand the
// control plane) then mark the row `retired` and clear its session/container link. Terminal: a
// retired agent is historical, not restartable (recreate makes a fresh one). ORG-CHANGING → the
// route gates it to admin (the human mirror of the registry's gated `agent.retire` capability).

import { AgentRepository } from '@domain/repositories/AgentRepository';
import { Agent, AgentId, UserId } from '@domain/entities/Agent';
import { RuntimeApiClient } from '@infrastructure/http/RuntimeApiClient';
import { AgentNotFoundError } from './AgentErrors';
import type { Logger } from 'winston';

export interface RetireAgentRequest {
  readonly agentId: AgentId;
  readonly ownerId: UserId;
}

export class RetireAgentUseCase {
  constructor(
    private readonly agentRepository: AgentRepository,
    private readonly runtimeApi: RuntimeApiClient,
    private readonly logger: Logger,
  ) {}

  async execute(req: RetireAgentRequest): Promise<Agent> {
    const agent = await this.agentRepository.findById(req.agentId);
    if (!agent) throw new AgentNotFoundError(req.agentId);
    // Best-effort teardown of any live sessions (mirrors StopAgentUseCase) — a runtime failure must
    // not block retirement; the runtime DELETE is idempotent (404 tolerated).
    try {
      const result = await this.runtimeApi.terminateAllSessionsForAgent(agent.id);
      this.logger.info('Agent retire — runtime sessions terminated', { agentId: agent.id, count: result.count });
    } catch (error: any) {
      this.logger.warn('Failed to terminate runtime sessions on retire (retiring anyway)', { agentId: agent.id, error: error?.message });
    }
    agent.retire(); // sets status='retired' + clears session/container
    const updated = await this.agentRepository.update(agent);
    this.logger.info('Agent retired', { agentId: agent.id });
    return updated;
  }
}
