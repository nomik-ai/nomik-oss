// 🔴 PRESENTATION LAYER — board read-model HTTP surface (next-UX P3). Read-only: the board's
// system-of-record is KV; this serves the queryable PG mirror (board_task). Member-gated, RLS-bound.

import { Response } from 'express';
import { ApiResponse, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { BoardRepository } from '../domain/BoardRepository';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class BoardController {
  constructor(
    private readonly board: BoardRepository,
    private readonly logger: Logger,
  ) {}

  async listTasks(req: AuthzRequest, res: Response): Promise<void> {
    const requestId = uuidv4();
    try {
      // `goal=none` → unattributed tasks; `goal=<uuid>` → that goal's tasks; omitted → all.
      const goalQ = typeof req.query.goal === 'string' ? req.query.goal : undefined;
      let goalId: string | null | undefined;
      if (goalQ === 'none') goalId = null;
      else if (goalQ !== undefined) {
        if (!UUID_RE.test(goalQ)) {
          res.status(422).json(ApiResponse.validationProblem('`goal` must be "none" or a uuid', req.path, [], requestId));
          return;
        }
        goalId = goalQ;
      }
      const channelId = typeof req.query.channel === 'string' ? req.query.channel : undefined;
      const state = typeof req.query.state === 'string' ? req.query.state : undefined;
      const limit = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) || undefined : undefined;

      const tasks = await this.board.listTasks({ goalId, channelId, state, limit });
      res.status(200).json(ApiResponse.success({ tasks }, requestId));
    } catch (err) {
      this.logger.error('Failed to list board tasks', { error: (err as Error).message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to list board tasks', req.path, requestId));
    }
  }
}
