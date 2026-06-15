// 🔴 PRESENTATION LAYER - /v1/me/* personal-scope routes.
//
// Owner-only by construction: every route here operates on the authenticated user's
// own principal (no `:userId` param to spoof). Mount target: /v1/me in server.ts.

import { Router, type RequestHandler } from 'express';
import { rateLimit } from '@nomik/platform';
import { MeContextController } from '@presentation/controllers/MeContextController';

// Personal-scope writes keyed by JWT userId. accounts-api routes don't run
// through principalContext, so 'principal' isn't an option — 'user' resolves to
// req.tokenData.userId (set by the shared auth middleware).
const limitWriteByUser: RequestHandler = rateLimit({ by: 'user', max: 10, windowMs: 60_000 });

export const createMeRoutes = (
  meContextController: MeContextController,
  authMiddleware: RequestHandler
): Router => {
  const router = Router();

  // D45 — personal context default (carried into new workspaces as the seed for
  // workspace_members.context_prefs). Per-workspace overrides live on workspaces-api.
  // Writes rate-limited per-user (consistency with workspaces-api side which is
  // limited via limitWriteByPrincipal).
  router.get('/context-default', authMiddleware, meContextController.getContextDefault);
  router.put('/context-default', authMiddleware, limitWriteByUser, meContextController.putContextDefault);

  // D-LOC-3 — personal locale preference (locale + timezone + working currency). Personal-only:
  // unlike context-default there is NO per-workspace override. See LOCALIZATION-CURRENCY-DATE.md.
  router.get('/locale', authMiddleware, meContextController.getLocale);
  router.put('/locale', authMiddleware, limitWriteByUser, meContextController.putLocale);

  // DEEP-AUDIT-2026-06-15 §2.1 — per-user wizard resume state (onboarding + per-workspace
  // context-genesis). :scope = 'onboarding' | 'context-genesis:<wsId>'. Closes the gap where the
  // wizards persisted to localStorage only (no cross-device resume; Genesis privacy answers never
  // reached the server). Writes rate-limited per-user.
  router.get('/wizard-state/:scope', authMiddleware, meContextController.getWizardState);
  router.put('/wizard-state/:scope', authMiddleware, limitWriteByUser, meContextController.putWizardState);

  // GDPR — personal-data snapshot + erase (the global identity facet only;
  // per-workspace exports/erases are owner-gated under workspaces-api).
  // POST (not GET): the FE client + the D16 contract both POST this, and it's a deliberate,
  // rate-limited personal-data action alongside erase-personal. Was registered as GET → the FE's
  // POST 404'd, so the export button never worked (DEEP-AUDIT §re-verify P1-25).
  router.post('/export-personal', authMiddleware, limitWriteByUser, meContextController.exportPersonal);
  router.post('/erase-personal', authMiddleware, limitWriteByUser, meContextController.erasePersonal);

  return router;
};
