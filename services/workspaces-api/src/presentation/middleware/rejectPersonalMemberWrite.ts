// 🔴 PRESENTATION LAYER — next-UX P1 (spaces): a personal space is immutable membership.
//
// The 🔒 private space is one human's permanent home. The migration-200 partial-unique
// index stops a SECOND personal space per owner; this guard stops a SECOND MEMBER in the
// one that exists. Mounted on POST /v1/workspaces/:id/members (the single add-a-person
// seam — addMember covers both the existing-user add AND the token-invite pivot), so an
// admin can never widen a personal space into a shared one. 409 WORKSPACE_PERSONAL_IMMUTABLE.
//
// Runs AFTER `scoped` (workspaceContext binds app.current_workspace), so the workspace row
// is visible under FORCEd RLS. `workspace_id = $1` is defense-in-depth on top of that scope.

import type { RequestHandler } from 'express';
import { Database, ApiResponse, IDENTITY_ERROR_CODES, createLogger, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';

const logger = createLogger({ service: 'workspaces-api' }).child({ component: 'rejectPersonalMemberWrite' });

export function rejectPersonalMemberWrite(db: Database): RequestHandler {
  return async (req, res, next) => {
    const wsId = (req as AuthzRequest).params?.id;
    const requestId = uuidv4();
    try {
      const r = await db.query<{ kind: string }>(
        'SELECT kind FROM workspace.workspaces WHERE id = $1',
        [wsId]
      );
      if (r.rows[0]?.kind === 'personal') {
        const body = ApiResponse.problemDetails(
          'workspace-personal-immutable',
          'Personal space membership is immutable',
          409,
          'A personal space is private to its single owner — members cannot be added.',
          req.path,
          { code: IDENTITY_ERROR_CODES.WORKSPACE_PERSONAL_IMMUTABLE, requestId }
        );
        res.setHeader('Content-Type', 'application/problem+json');
        res.status(409).json(body);
        return;
      }
      next();
    } catch (err) {
      // Fail closed on a probe error — a membership write must not slip through
      // when we couldn't confirm the space's kind. Surface the error to the log.
      logger.error('personal-kind probe failed', {
        workspaceId: wsId,
        path: req.path,
        err: err instanceof Error ? err.message : String(err),
      });
      res.setHeader('Content-Type', 'application/problem+json');
      res.status(500).json(
        ApiResponse.internalServerProblem(
          'Failed to verify workspace kind before member write',
          req.path,
          requestId
        )
      );
    }
  };
}
