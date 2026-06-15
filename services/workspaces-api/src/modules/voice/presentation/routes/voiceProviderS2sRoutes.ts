// 🔴 PRESENTATION — WS5 G5: voice-provider resolve S2S route.
//
//   POST /v1/_s2s/voice-providers   (empty body)   (requireServiceAuth('voice-worker'))
//     → { deepgram: { apiKey? }, cartesia: { apiKey? } }
//
// The voice-worker (a separate, shared-pool process) calls this at job start to use the call's
// workspace's BYO speech keys for THIS session. V-02: the workspaceId comes from the VERIFIED
// per-job token's claims (minted by the control plane at dispatch), NOT the request body — so a
// worker can only fetch keys for the one workspace its token was scoped to. Keys never transit
// LiveKit; the decrypted key is fetched here over a service-pinned S2S call and fed straight to the
// per-session plugin constructor. When a workspace has no binding we return {} for that provider and
// the worker falls back to its own managed env key.
//
// No req.ctx (no user middleware). V-02: the workspaceId is taken from the VERIFIED
// per-job token's bound claims (minted by the control plane at dispatch), NOT the
// request body — otherwise any holder of one voice-worker token could name an
// arbitrary workspaceId and exfiltrate that tenant's decrypted BYO speech keys. RLS
// is bound from the token-derived workspaceId via db.runInWorkspace (D50). Mounted at
// /v1 (see server.ts).

import { type Request, type Response, Router } from 'express';
import { type Database, requireServiceAuth, ApiResponse, getKillswitch, type ServiceAuthedRequest } from '@nomik/platform';
import { resolveVoiceProviders } from '../../infrastructure/resolveVoiceProviders';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createVoiceProviderS2sRoutes(db: Database): Router {
  const router = Router();
  const auth = requireServiceAuth('voice-worker');

  router.post('/_s2s/voice-providers', auth, async (req: Request, res: Response) => {
    // Authorize off the TOKEN, not the body. The control plane bound this token to
    // exactly one workspace at dispatch; a mismatched/absent claim is a 403.
    const claims = (req as ServiceAuthedRequest).servicePrincipal?.claims ?? {};
    const workspaceId = typeof claims.workspaceId === 'string' ? claims.workspaceId : undefined;
    if (!workspaceId || !UUID_RE.test(workspaceId)) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'token missing workspaceId claim', req.path, { code: 'FORBIDDEN' }));
      return;
    }
    try {
      // Kill-switch belt-and-suspenders on top of LiveKitWebhookController's
      // gate: if a stale webhook race somehow dispatched a call before the
      // killswitch invalidate hit, returning empty providers makes the
      // voice-worker's per-session plugin constructor fail fast — no STT/TTS
      // billing meter starts.
      const ks = await getKillswitch(db, workspaceId);
      if (ks?.paused) {
        res.setHeader('Cache-Control', 'no-store');
        res.json(ApiResponse.success({}));
        return;
      }
      const providers = await db.runInWorkspace({ workspaceId }, () => resolveVoiceProviders(db, workspaceId));
      res.setHeader('Cache-Control', 'no-store'); // a decrypted-secret response must never be cached
      res.json(ApiResponse.success(providers));
    } catch (err) {
      res.status(500).json(ApiResponse.problemDetails('internal-error', 'Internal Server Error', 500, err instanceof Error ? err.message : 'failed to resolve voice providers', req.path, { code: 'INTERNAL_ERROR' }));
    }
  });

  return router;
}
