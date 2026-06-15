// 🔴 PRESENTATION — accounts-api → workspaces-api GDPR personal-data erase.
//
// One internal s2s route pinned to caller `accounts-api` (the owner of the erase UX +
// identity.principals). accounts-api resolves the caller's own principalId, POSTs here,
// then clears context_default LAST. This service owns the connector + notification
// tables, so the destructive cross-workspace deletes run here, in one superuser
// transaction. SECURITY-FIXES.md Ticket 1.
//
// Trusted-caller invariant: principalId (URL param, drives the connector_binding delete) and userId
// (body, drives the notification delete) are vouched as the SAME identity by accounts-api, which
// derives BOTH server-side from the verified caller token (req.tokenData → ensurePrincipalId), never
// from user input. The requireServiceAuth('accounts-api') pin is the trust boundary; this route does
// not re-derive the pair (identity.principals lives in accounts-api, not here).

import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { requireServiceAuth, ApiResponse, type Logger } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import { erasePersonalData } from '../../application/services/erasePersonalData';

const principalIdParam = z.string().uuid();
const bodySchema = z.object({ userId: z.string().uuid() });

export function createInternalEraseS2sRoutes(logger: Logger): Router {
  const router = Router();

  // Pinned to the two services allowed to vouch a (principalId, userId) pair:
  // accounts-api (the identity owner — self-serve erase, derives both from the
  // verified caller token) and backoffice-api (operator-grade GDPR erase —
  // resolves the pair via its read-only identity.principals view and gates the
  // action behind superadmin + typed confirmation, BACKOFFICE-360 B6).
  router.use(requireServiceAuth(['accounts-api', 'backoffice-api']));

  // POST /principals/:principalId/erase-personal-data — destroy the principal's
  // personal connector credentials + notification PII across all workspaces.
  // Idempotent (re-running returns 200 with zero counts).
  router.post(
    '/principals/:principalId/erase-personal-data',
    async (req: Request, res: Response): Promise<void> => {
      const requestId = uuidv4();
      const idParse = principalIdParam.safeParse(req.params.principalId);
      if (!idParse.success) {
        res.status(400).json(
          ApiResponse.validationProblem('Invalid principal id', req.originalUrl,
            [{ field: 'principalId', message: 'must be a UUID', code: 'INVALID_VALUE' }], requestId),
        );
        return;
      }
      const bodyParse = bodySchema.safeParse(req.body ?? {});
      if (!bodyParse.success) {
        res.status(422).json(
          ApiResponse.validationProblem('Invalid body', req.originalUrl,
            [{ field: 'userId', message: 'userId (UUID) is required', code: 'REQUIRED' }], requestId),
        );
        return;
      }
      try {
        const result = await erasePersonalData(idParse.data, bodyParse.data.userId, logger);
        res.status(200).json(ApiResponse.success(result, requestId));
      } catch (err: any) {
        logger.error('internal erase-personal-data failed', { error: err?.message, requestId });
        res.status(500).json(
          ApiResponse.internalServerProblem('Failed to erase personal data', req.originalUrl, requestId),
        );
      }
    },
  );

  return router;
}
