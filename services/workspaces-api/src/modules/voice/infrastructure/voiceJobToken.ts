// 🟡 INFRASTRUCTURE — WS5 voice per-job S2S token (V-01/V-02/V-05 fix).
//
// The voice-worker pool is a SINGLE trust boundary holding ONE shared service
// identity. Before this, the worker self-minted a fleet-wide `sub=voice-worker`
// token and the brain-relay (/voice/turn, /voice/interrupt) + provider-resolve
// (/_s2s/voice-providers) trusted the workspaceId/channelId/agentId from the
// REQUEST BODY — so any holder of one worker token could drive any tenant's
// agent and exfiltrate any tenant's decrypted speech keys.
//
// Fix: the CONTROL PLANE (which already authoritatively knows the call's
// workspace/channel/agent at dispatch) mints a short-lived token whose CLAIMS
// bind it to exactly that (workspace, channel, agent). The worker forwards this
// token verbatim and no longer holds the signing key; the receivers authorize
// off the verified token claims, never the body. A leaked/abused token is then
// scoped to one call, not the whole fleet.

import { mintServiceToken, SERVICE_AUDIENCE } from '@nomik/platform';

export interface VoiceJobClaims {
  workspaceId: string;
  channelId: string;
  // Optional 1:1 binding. SIP/inbound phone calls (CallController, LiveKitWebhookController)
  // ring ONE specific agent and bind the token to it. The in-app CHANNEL room omits it: the
  // transcript posts plainly and the channel's responder policy decides who answers (so a
  // stale URL agentId can't dead-end the room). The relay honours agentId when present,
  // else routes channel-scoped.
  agentId?: string;
}

// A call can be long (a support line on hold); the token must outlive it. Scoped to one
// (workspace, channel[, agent]) so even a full leak grants only that one room's surface —
// far tighter than the prior fleet-wide token's 5m × everything.
export const VOICE_JOB_TOKEN_TTL = '6h';

/** Mint the per-job voice-worker token carried in LiveKit dispatch metadata. */
export function mintVoiceJobToken(claims: VoiceJobClaims): string {
  return mintServiceToken('voice-worker', SERVICE_AUDIENCE, {
    ttl: VOICE_JOB_TOKEN_TTL,
    claims: {
      workspaceId: claims.workspaceId,
      channelId: claims.channelId,
      ...(claims.agentId ? { agentId: claims.agentId } : {}),
    },
  });
}
