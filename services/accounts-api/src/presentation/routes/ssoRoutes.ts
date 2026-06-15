// 🔴 PRESENTATION LAYER — SSO routes.
// Per WS-SSO-V1-GOOGLE-GITHUB.md §4 + §9 (rate limits).

import { Router, type RequestHandler } from 'express';
import { rateLimit } from '@nomik/platform';
import type { SsoController } from '@presentation/controllers/SsoController';

const ONE_MINUTE = 60 * 1000;
const FIVE_MINUTES = 5 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;

// Per spec §9 — distinct buckets so a flood on one route doesn't poison the
// others. /start uses IP because there's no JWT yet; /link/start uses user
// because it's authed; /callback is wider because legitimate retries during
// transient IdP errors are normal.
const startLimiter = rateLimit({ id: 'sso:start', by: 'ip', max: 20, windowMs: ONE_MINUTE });
const callbackLimiter = rateLimit({ id: 'sso:callback', by: 'ip', max: 30, windowMs: FIVE_MINUTES });
const linkStartLimiter = rateLimit({ id: 'sso:link-start', by: 'user', max: 10, windowMs: ONE_HOUR });
const unlinkLimiter = rateLimit({ id: 'sso:unlink', by: 'user', max: 10, windowMs: ONE_HOUR });

export const createSsoRoutes = (
  controller: SsoController,
  authMiddleware: RequestHandler,
): Router => {
  const router = Router();

  // Public — provider listing for the FE button row.
  router.get('/providers', controller.providers);

  // Public — start a sign-in flow.
  router.get('/:kind/start', startLimiter, controller.start);

  // Public — OAuth provider callback. Both GET (Google/GitHub Authorization
  // Code) supported; POST is reserved for the SAML binding in v3.
  router.get('/:kind/callback', callbackLimiter, controller.callback);

  // Authed — link a provider to the currently signed-in account.
  router.post('/:kind/link/start', authMiddleware, linkStartLimiter, controller.linkStart);

  // Authed — list linked identities.
  router.get('/identities', authMiddleware, controller.identities);

  // Authed — unlink an identity. LAST_AUTH_METHOD guarded in the use case.
  router.delete('/identities/:id', authMiddleware, unlinkLimiter, controller.unlink);

  return router;
};
