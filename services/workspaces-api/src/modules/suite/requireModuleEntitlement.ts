// 🔴 SUITE — the server-side ENTITLEMENT FENCE for a module's API surface (SMB-SUITE-SPEC §5).
//
// The suite UI hides a non-entitled module (features/suite/components/FeatureGate.tsx), but hiding is
// NOT enforcing — a direct API call, or an agent's invoice_* MCP tool, must hit the SAME §5 resolver
// server-side or the gate is cosmetic. This middleware resolves the module's state
// (FLAG ∧ ENTITLEMENT ∧ EDITION) for the request's workspace and 403s anything but ON — the exact gate
// SuiteController.installModule uses ("you can't use what you're not entitled to"), lifted to a route
// guard. Mount it AFTER workspaceContext: it reads req.ctx.workspaceId and getEntitlements runs under the
// request's RLS scope.

import type { RequestHandler, Response, NextFunction } from 'express';
import { ApiResponse, edition, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from 'winston';
import type { EntitlementService } from '@application/services/EntitlementService';
import type { FeatureFlagReader } from './FeatureFlagReader';
import { MODULE_REGISTRY, resolveModuleState } from './registry';

/** A route guard that requires the workspace's plan to entitle `moduleId` (state === 'on'). Throws at
 *  wire time for an unknown module id (a wiring bug, not a request error). */
export function requireModuleEntitlement(
  entitlements: EntitlementService,
  flags: FeatureFlagReader,
  moduleId: string,
  logger: Logger,
): RequestHandler {
  const module = MODULE_REGISTRY.find((m) => m.id === moduleId);
  if (!module) throw new Error(`requireModuleEntitlement: unknown module "${moduleId}"`);
  return async (req: AuthzRequest, res: Response, next: NextFunction): Promise<void> => {
    const requestId = uuidv4();
    const workspaceId = req.ctx?.workspaceId;
    if (!workspaceId) { res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId)); return; }
    try {
      const { entitlements: ent } = await entitlements.getEntitlements(workspaceId);
      const wsFlags = await flags.getFlags(workspaceId);
      const state = resolveModuleState(module, ent.features as unknown as Record<string, unknown>, edition(), wsFlags);
      if (state !== 'on') {
        res.status(403).json(ApiResponse.forbiddenProblem(`${module.name} isn’t available for this workspace`, req.path, requestId));
        return;
      }
      next();
    } catch (error: any) {
      logger.error('module entitlement check failed', { error: error.message, requestId, moduleId });
      res.status(500).json(ApiResponse.internalServerProblem('entitlement check failed', req.path, requestId));
    }
  };
}
