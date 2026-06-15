// 🔴 PRESENTATION LAYER — voice CHANNEL provisioning S2S (WS5 D-VOICE-26/34).
//
//   POST /api/sandbox/_s2s/voice-channel/channel   (requireServiceAuth('workspaces-api'))
//
// workspaces-api owns telephony (the LiveKit webhook + outbound CallController) but channels live
// here, in their domain owner. So when a phone call starts, workspaces-api calls this to materialize
// the real `grp.` channel that backs the call — BEFORE it dispatches the voice-worker — and uses the
// returned channelId in the dispatch metadata. The call then flows through the channel transcript
// exactly like a browser room (D-VOICE-32): the sidebar shows the call the instant it connects, and
// the spoken exchange is readable chat.
//
// Distinct caller from voiceS2sRoutes (the voice-worker's `/turn` relay): this is workspaces-api, so
// it gets its own router + service-auth pin. The SIP caller is a synthetic `voice:<e164>` human
// (classified by the gateway's isHuman `voice:` rule). The channel id is derived deterministically
// from the stable SIP call id so a re-entrant webhook (participant_joined can fire twice) resolves to
// the SAME channel — one call, one sidebar entry.
//
// wsId() inside the gateway reads operatorContext (ALS), so the create runs inside
// operatorContext.run({workspaceId}). No db.runInWorkspace: createOrGetMediaRoomChannel only writes
// the channel's NATS-KV metadata (no PG / no agent fan-out).

import { Router, type Request, type Response } from 'express';
import { requireServiceAuth, ApiResponse } from '@nomik/platform';
import { operatorContext } from '../../infrastructure/messaging/operatorContext';
import type { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';

const ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const E164_RE = /^\+?\d{6,20}$/;

export function createVoiceChannelS2sRoutes(messaging: AgentMessagingAppService): Router {
  const router = Router();
  router.use(requireServiceAuth('workspaces-api'));

  // POST /channel — create-or-get the grp. channel backing a phone call.
  // Body: { workspaceId, agentId, peerE164, direction: 'inbound'|'outbound', callKey }
  // Returns: { channelId } — workspaces-api puts this in the voice-worker dispatch metadata.
  router.post('/channel', async (req: Request, res: Response) => {
    const { workspaceId, agentId, peerE164, direction, callKey } = req.body ?? {};
    for (const [k, v] of Object.entries({ workspaceId, agentId })) {
      if (!v || typeof v !== 'string' || !ID_RE.test(v)) {
        res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, `${k} required, must match ${ID_RE}`, req.path));
        return;
      }
    }
    if (!peerE164 || typeof peerE164 !== 'string' || !E164_RE.test(peerE164)) {
      res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, 'peerE164 required (E.164 digits)', req.path));
      return;
    }
    if (direction !== 'inbound' && direction !== 'outbound') {
      res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, "direction must be 'inbound' or 'outbound'", req.path));
      return;
    }
    if (!callKey || typeof callKey !== 'string') {
      res.status(400).json(ApiResponse.problemDetails('invalid-field', 'Bad Request', 400, 'callKey required', req.path));
      return;
    }
    if (!messaging.isReady()) {
      res.status(503).json(ApiResponse.problemDetails('messaging-unavailable', 'Service Unavailable', 503, 'agent messaging transport not connected', req.path));
      return;
    }

    // Deterministic, idempotent channel id from the stable SIP call id (sanitized to the channel-id
    // charset). A re-fired webhook resolves to the same channel via create-or-get.
    const channelId = `grp.${callKey.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 120)}`;
    const humanMemberId = `voice:${peerE164}`;
    const origin = direction === 'inbound' ? 'phone_inbound' : 'phone_outbound';

    try {
      const channel = await operatorContext.run(
        { principalId: humanMemberId, principalName: peerE164, workspaceId },
        async () => {
          messaging.recordHuman(humanMemberId, peerE164);
          return messaging.createOrGetMediaRoomChannel({
            channelId,
            title: peerE164,
            humanMemberId,
            agentId,
            media: { mode: 'voice', origin },
          });
        },
      );
      res.status(200).json({ channelId: channel.id });
    } catch (e) {
      res.status(500).json(ApiResponse.problemDetails('channel-create-failed', 'Internal Server Error', 500, String((e as Error)?.message || e), req.path));
    }
  });

  return router;
}
