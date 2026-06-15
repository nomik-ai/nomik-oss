// 🔴 PRESENTATION LAYER — WS5 voice PR2: LiveKit room-join token.
//
//   POST /v1/voice/rooms/:channelId/join   → { token, url, identity, roomName }
//
// The workspace-web video UI (apps/workspace-web .../voice/api/voiceRoomApi.ts +
// hooks/useVoiceRoom.ts) calls this to obtain a scoped LiveKit AccessToken (JWT)
// + the SFU ws URL so the browser can join a media room. The UI reads `token` +
// `url` (required) and optional `identity` + `roomName` — this response matches
// those keys exactly (NOT `livekit_url`; the UI reads `url`).
//
// Identity = req.principal.id (the human principal; D8). Display name comes from
// req.user.displayName (the JWT claim) — the Principal union carries no name.
// Room name is `ch-<workspaceId>-<channelId>` — namespaced by the caller's
// SERVER-AUTHENTICATED workspace so a foreign/guessed channelId (or the shared
// `global` #general id) can never resolve to another tenant's room (V-04). The
// human join token and the agent dispatch below both derive the SAME name.
//
// LiveKit creds (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET) are read
// directly here, like the SipClient infra factory. When any is unset we return a
// 503 problem (voice_livekit_unconfigured) instead of throwing — the route mounts
// unconditionally so an unconfigured dev install still answers (fail-closed, not
// a 404 the UI would mistake for "endpoint not shipped").

import type { Response } from 'express';
import { z } from 'zod';
import { ApiResponse, IDENTITY_ERROR_CODES, createLogger, getPrincipalDisplay, type AuthzRequest } from '@nomik/platform';
import { v4 as uuidv4 } from 'uuid';

const logger = createLogger({ service: 'workspaces-api' }).child({ component: 'RoomController' });
import { AccessToken, AgentDispatchClient, RoomServiceClient } from 'livekit-server-sdk';
import { mintVoiceJobToken } from '../../infrastructure/voiceJobToken';

// Channel ids are `grp.<uuid>`, `global`, etc. Guard the path param before it
// becomes a LiveKit room name (defense-in-depth against room-name injection).
const CHANNEL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

// The UI sends `{}` today; honor an optional capabilities hint for forward-compat
// (PR2 keeps canPublish true regardless — the hint is advisory until PR3 scoping).
const joinSchema = z.object({
  // Optional: dispatch this agent's voice-worker into the room on join, so a
  // browser room actually has an agent to talk to (the SIP webhook path only
  // fires for inbound PHONE). Also accepted as ?agentId= query param.
  agentId: z.string().min(1).optional(),
  capabilities: z
    .object({ mic: z.boolean().optional(), cam: z.boolean().optional() })
    .optional(),
});

export class RoomController {
  constructor(private readonly deps: { url?: string; apiKey?: string; apiSecret?: string }) {}

  join = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = uuidv4();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }

    const { url, apiKey, apiSecret } = this.deps;
    if (!url || !apiKey || !apiSecret) {
      res.status(503).json(ApiResponse.problemDetails(
        'voice-livekit-unconfigured',
        'Voice Unavailable',
        503,
        'LiveKit is not configured on this deployment (LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET).',
        req.path,
        { code: IDENTITY_ERROR_CODES.VOICE_LIVEKIT_UNCONFIGURED, requestId },
      ));
      return;
    }

    const parsed = joinSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.message, req.path, [], requestId));
      return;
    }

    const channelId = req.params.channelId;
    if (!CHANNEL_ID_RE.test(channelId)) {
      res.status(422).json(ApiResponse.validationProblem('invalid channelId', req.path, [], requestId));
      return;
    }
    // V-04: cross-tenant room-join IDOR. The room name MUST be namespaced by the
    // caller's SERVER-AUTHENTICATED workspace (req.ctx.workspaceId — already gated
    // by requireRole('member')), NOT by the raw channelId. Without this, the bare
    // `ch-<channelId>` namespace is GLOBALLY FLAT: a member of workspace A who
    // learns/guesses workspace B's channelId (SIP ids leak via transcripts/logs;
    // the #general voice room's id is the literal 'global' — identical for every
    // tenant) could mint a publish/subscribe token for B's live call room. Binding
    // the room to the caller's own workspace means a foreign channelId can only ever
    // resolve to an (empty) room in the caller's OWN namespace — never B's room.
    // (Within-workspace channel-membership scoping needs runtime-api channel data —
    // tracked as a follow-up; this closes the cross-tenant exposure.)
    const roomName = `ch-${req.ctx.workspaceId}-${channelId}`;
    // Diarization identity = the USER id (auth.users.id), NOT req.principal.id (the
    // identity.principals row id — a DIFFERENT id-space). The chat transcript and
    // workspace-web identify a human by their user id (getOperatorId()), and the
    // voice turn's `from` flows from this LiveKit identity → the transcript. Tagging
    // it with req.principal.id made the caller render as an unrecognized number
    // instead of "you". For humans req.principal.userId is that user id; agents (no
    // userId) keep their principal id.
    const identity = req.principal.type === 'human' ? req.principal.userId : req.principal.id;
    const name = getPrincipalDisplay(req).displayName;

    const at = new AccessToken(apiKey, apiSecret, { identity, ...(name ? { name } : {}) });
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
    const token = await at.toJwt();

    // Channel-scoped agent dispatch: put a voice-worker in the room so whoever speaks
    // is heard. This is an OUTBOUND LiveKit call (no inbound webhook / Funnel needed,
    // unlike the SIP path). The room is the CHANNEL's room — we ALWAYS dispatch a worker;
    // the transcript flows through the channel and its responder policy decides who answers
    // (identical to text chat). There is NO single-agent binding — that's what hung a room
    // for 60s when the URL carried a stale agentId. Soft-fail: if dispatch fails, still
    // return the token so the human joins anyway.
    try {
      // Idempotent dispatch: a room needs exactly ONE voice-worker. Without this,
      // every re-join (page refresh, a second human, a dev StrictMode double-mount)
      // spawns another worker and they pile up. We check the ACTUAL participants —
      // not dispatch records, which linger in LiveKit after a worker restart and would
      // wrongly suppress a needed re-dispatch (leaving the room with no worker). LiveKit
      // gives a dispatched worker an "agent-<jobId>" identity; humans/SIP join with their
      // user-id/number, so an "agent-" identity == our voice-worker already present. On a
      // list failure we dispatch anyway — better a worker than none.
      let workerPresent = false;
      try {
        const rooms = new RoomServiceClient(url, apiKey, apiSecret);
        const participants = await rooms.listParticipants(roomName);
        workerPresent = participants.some((p) => p.identity.startsWith('agent-'));
      } catch (e) {
        logger.error('voice.list_participants.failed', { err: e instanceof Error ? e.message : String(e) });
      }
      if (!workerPresent) {
        const dispatchClient = new AgentDispatchClient(url, apiKey, apiSecret);
        // V-01/V-02/V-05: per-job token bound to (workspace, channel); the worker forwards
        // it and the relay authorizes off its claims, never the body.
        const jobToken = mintVoiceJobToken({ workspaceId: req.ctx.workspaceId, channelId });
        await dispatchClient.createDispatch(roomName, 'voice-worker', {
          // participantId = the human's real principal id (so the transcript attributes
          // voice turns to the actual caller, not a synthetic one); participantName =
          // their display name so the relay stops labelling them "Voice caller".
          metadata: JSON.stringify({ workspaceId: req.ctx.workspaceId, channelId, token: jobToken, participantId: identity, ...(name ? { participantName: name } : {}) }),
        });
      }
    } catch (e) {
      logger.error('voice.agent_dispatch.failed', { err: e instanceof Error ? e.message : String(e) });
    }

    res.status(200).json(ApiResponse.success({ token, url, identity, roomName }, requestId));
  };
}
