// 🔴 PRESENTATION LAYER — CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING D-CPBH-7.
//
//   POST /api/sandbox/_s2s/waker-assertion/mint   (requireServiceAuth('workspaces-api'))
//
// The X-Waker-Assertion (the unforgeable acting-principal token that lets an agent use a human's
// PERSONAL connector binding for a turn) is minted by runtime-api, which alone holds the
// SERVICE_S2S_* signing key. The 1:1 DM + channel + ask paths mint it in-process (the gateway owns a
// WakerAssertionMinter). But the APPROVAL-resolution wake originates in workspaces-api
// (ApprovalNotifier), which can't sign runtime-api's token — so it calls this endpoint over S2S to
// mint, then stamps the result on the inbox envelope. ONE signer, ONE verify anchor
// (resolveActingPrincipal pins expectedCaller='runtime-api') — see the spec §2.2 option (a).
//
// Distinct caller from voiceChannelS2sRoutes (also workspaces-api) → its own router + service-auth
// pin, mounted at the MORE SPECIFIC path before the broad agents-api `_s2s` router.

import { Router, type Request, type Response } from 'express';
import { requireServiceAuth, ApiResponse, type Database } from '@nomik/platform';
import { WakerAssertionMinter } from '../../infrastructure/auth/WakerAssertionMinter';

const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

export function createWakerAssertionS2sRoutes(db: Database): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));
  // One minter for the router (its agentId→agentPrincipalId cache survives across calls).
  const minter = new WakerAssertionMinter(db);

  // POST /mint — Body: { actingPrincipalId, agentId, workspaceId }
  // Returns: { assertion } on success, or 422 `unmintable` when the minter declines (unresolvable
  // agent / no S2S key) so the caller fails CLOSED (omits the assertion → workspace-scope connectors).
  router.post('/mint', async (req: Request, res: Response) => {
    const { actingPrincipalId, agentId, workspaceId } = (req.body ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries({ actingPrincipalId, agentId, workspaceId })) {
      if (!v || typeof v !== 'string' || !ID_RE.test(v)) {
        res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, `${k} required, must match ${ID_RE}`, req.path));
        return;
      }
    }
    const assertion = await minter.mint(actingPrincipalId as string, agentId as string, workspaceId as string);
    if (!assertion) {
      // Fail-closed signal — the agent will act with workspace-scope connectors only.
      res.status(422).json(ApiResponse.problemDetails('unmintable', 'Unprocessable Entity', 422, 'assertion could not be minted (unresolvable agent or no signing key)', req.path));
      return;
    }
    res.status(200).json({ assertion });
  });

  return router;
}
