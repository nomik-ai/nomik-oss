// 🔴 PRESENTATION LAYER — workspace lifecycle s2s ops (workspaces-api → runtime-api).
//
//   DELETE /api/sandbox/_s2s/workspaces/:workspaceId/sessions        (GDPR erase teardown, P1-20)
//   POST   /api/sandbox/_s2s/workspaces/:workspaceId/cap-hard-attach (cost-cap hot-add, P1-31)
//
// Both are workspace-scoped calls workspaces-api makes into runtime-api around a workspace's
// lifecycle. Pinned to the workspaces-api caller; mounted at the MORE SPECIFIC path BEFORE the broad
// agents-api `_s2s` router (whose requireServiceAuth('agents-api') would otherwise reject the token).
//
// • DELETE …/sessions — the workspace-scoped twin of the per-agent teardown (P1-15). On erase,
//   terminate every active sandbox session so containers don't keep running with the about-to-be-
//   deleted workspace's data mounted. RLS-CONTEXT BIND: `sandbox_sessions` is workspace-scoped under
//   FORCEd RLS; we already HAVE the workspaceId (route param; the caller owns the erase) so there's no
//   resolver hop — wrap the controller in db.runInWorkspace so the mark-terminated write-back is scoped.
//
// • POST …/cap-hard-attach — on workspace CREATE, hot-add the new workspace's per-account
//   cost.cap.hard.<wsId> subscription so its WS3 hard cost cap is enforced immediately, instead of
//   only after the next runtime-api restart re-enumerates (P1-31). Idempotent; boot enum reconciles.

import { Router, type Request, type Response } from 'express';
import { requireServiceAuth, ApiResponse, type Database } from '@nomik/platform';
import { SandboxSessionController } from '../controllers/SandboxSessionController';
import type { CostCapHardSubscriber } from '../../infrastructure/messaging/CostCapHardSubscriber';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createWorkspaceLifecycleS2sRoutes(
  sessionController: SandboxSessionController,
  capHardSubscriber: CostCapHardSubscriber,
  db: Database,
): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));

  // GDPR erase teardown (P1-20).
  router.delete('/:workspaceId/sessions', async (req: Request, res: Response) => {
    const workspaceId = req.params.workspaceId;
    if (!workspaceId || !UUID_RE.test(workspaceId)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-workspace-id', 'Bad Request', 400,
        'workspaceId is required and must be a UUID', req.path));
      return;
    }
    await db.runInWorkspace({ workspaceId }, () => sessionController.terminateAllForWorkspace(req, res));
  });

  // Cost-cap hard-enforcement hot-add (P1-31). Idempotent (a re-attach is a no-op); the subscriber's
  // boot enumeration is the backstop if this misses, so a success response just means "attach
  // attempted" — failures are non-fatal to the caller (it logs + relies on the next restart).
  router.post('/:workspaceId/cap-hard-attach', async (req: Request, res: Response) => {
    const workspaceId = req.params.workspaceId;
    if (!workspaceId || !UUID_RE.test(workspaceId)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-workspace-id', 'Bad Request', 400,
        'workspaceId is required and must be a UUID', req.path));
      return;
    }
    try {
      await capHardSubscriber.attachWorkspaceById(workspaceId);
      res.json(ApiResponse.success({ workspaceId, attached: true }));
    } catch (err) {
      res.status(502).json(ApiResponse.problemDetails('cap-hard-attach-failed', 'Bad Gateway', 502,
        err instanceof Error ? err.message : 'cap-hard attach failed', req.path));
    }
  });

  return router;
}
