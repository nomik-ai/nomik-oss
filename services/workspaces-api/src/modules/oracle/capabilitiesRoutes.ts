// 🔴 PRESENTATION LAYER - WS7 §3 — capabilities route.
//
// Single GET /v1/capabilities — no workspace param (the registry is
// deployment-wide, not per-tenant; per-tenant gating is the per-call
// `can(principal, primitive, ctx)` check downstream). Auth-required so we
// don't leak the capability surface to anonymous probes (low-stakes
// information, but auth keeps it off the unauth crawl).

import { Router, type RequestHandler } from 'express';
import type { CapabilitiesController } from './CapabilitiesController';

export function createCapabilitiesRoutes(
  controller: CapabilitiesController,
  authMiddleware: RequestHandler
): Router {
  const router = Router();
  router.get('/capabilities', authMiddleware, (req, res) =>
    controller.getCapabilities(req as any, res));
  return router;
}
