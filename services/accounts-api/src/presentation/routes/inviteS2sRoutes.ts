// 🔴 PRESENTATION — invite-driven email verification (s2s).
//
// accounts-api is the single owner of auth.users (see InviteController in
// workspaces-api). When an invitee accepts a workspace invite, they've proven
// control of the invited email — we emailed the token there and they
// authenticated as that address. workspaces-api therefore asks US (over signed
// s2s, pinned to caller `workspaces-api`) to mark the email verified, instead
// of reaching across the service boundary to write auth.users itself.
//
// Mounted at /v1/internal/_s2s — a DISTINCT prefix from /v1/admin/_s2s (which
// is wholesale-pinned to backoffice-api), so the two caller pins don't collide.

import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireServiceAuth, ApiResponse } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { UserRepository } from '@domain/repositories/UserRepository';

const bodySchema = z.object({ email: z.string().email() });

export function createInviteS2sRoutes(userRepository: UserRepository, logger: Logger): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));

  // POST /v1/internal/_s2s/verify-email — idempotent. 200 whether or not the
  // user existed / was already verified (don't leak account existence to the
  // caller; the invite flow already validated the email match upstream).
  router.post('/verify-email', async (req: Request, res: Response): Promise<void> => {
    const requestId = uuidv4();
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem('Invalid body', req.path,
        [{ field: 'email', message: 'valid email required', code: 'INVALID_VALUE', value: req.body?.email }], requestId));
      return;
    }
    try {
      const user = await userRepository.findByEmail(parsed.data.email);
      if (user && !user.emailVerified) {
        await userRepository.update(user.id, { isEmailVerified: true });
        logger.info('invite-verify: email marked verified on invite accept', { userId: user.id, requestId });
      }
      res.status(200).json(ApiResponse.success({ verified: true }, requestId));
    } catch (error: any) {
      logger.error('invite-verify: failed', { error: error.message, requestId });
      res.status(500).json(ApiResponse.internalServerProblem('Failed to verify email', req.path, requestId));
    }
  });

  return router;
}
