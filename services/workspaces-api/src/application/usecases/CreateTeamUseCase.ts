// 🟢 APPLICATION LAYER - Create Team Use Case (Universal Architecture Standard)

import type { Logger } from 'winston';
import type { TeamRepository, TeamRow } from '../../domain/repositories/TeamRepository';

export interface CreateTeamRequest {
  readonly name: string;
  readonly description?: string;
}

export interface CreateTeamResult {
  readonly team: TeamRow;
}

export class CreateTeamUseCase {
  constructor(
    private readonly teamRepository: TeamRepository,
    private readonly logger: Logger
  ) {}

  async execute(data: CreateTeamRequest, ownerId: string, ownerEmail: string): Promise<CreateTeamResult> {
    if (!data.name || !data.name.trim()) {
      throw new Error('Team name is required');
    }
    if (!ownerId || !ownerEmail) {
      throw new Error('Owner identity is required');
    }

    const team = await this.teamRepository.createTeam({
      name: data.name.trim(),
      description: data.description,
      ownerId,
      ownerEmail
    });
    this.logger.info('Team created successfully', { id: team.id, ownerId });
    return { team };
  }
}
