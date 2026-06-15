// 🔴 PRESENTATION LAYER — WS5 voice PR1: LiveKit inbound webhook receiver.
//
//   POST /v1/voice/livekit/webhook   (LiveKit-signed; no JWT / req.ctx)
//
// LiveKit posts to ONE project-level URL (no per-binding path params), so a
// dedicated path is correct here (unlike per-binding /v1/webhooks/:kind/:ws/:b).
// The body bytes are captured by server.ts's express.json({verify}) guard
// (extended for this path) → req.rawBody. We verify with the SDK
// WebhookReceiver, then resolve the call by the DIALED number attribute
// sip.trunkPhoneNumber → workspace + default agent, upsert a workspace.call row,
// and dispatch the voice-worker into the room.
//
// Classify by the dialed number, NOT by room-name prefix (D-VOICE-26).
// Verified SIP attribute keys (LiveKit 2026-05-27): dialed = sip.trunkPhoneNumber;
// caller = sip.phoneNumber; call id = sip.callID.
//
// D-VOICE-31 (the live blocker): the dialed-number → workspace lookup reads the
// dedicated NON-RLS routing index workspace.voice_inbound_routing (migration
// 137), mirroring the WhatsApp Tech-Provider precedent. A bare SELECT on the
// FORCE-RLS workspace.voice_number with no `app.current_workspace` GUC bound
// returns 0 rows — the call could never be routed. We only enter
// runInWorkspace({workspaceId}) once the routing row gives us the workspace, for
// the workspace.call INSERT.
//
// Gap 2 — `WebhookEvent.participant` is "set when event is participant_* or
// track_*" (livekit-server-sdk @livekit/protocol WebhookEvent doc), so the SIP
// participant carrying sip.* attributes is NOT present on `room_started`. We key
// dispatch off `participant_joined` (the SIP leg is guaranteed present there).
// Idempotency via ON CONFLICT (workspace_id, external_call_sid) keeps the call
// row single even though both events fire and the participant could rejoin.

import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { type Database, getKillswitch } from '@nomik/platform';
import type { WebhookReceiver, AgentDispatchClient } from 'livekit-server-sdk';
import type { VoiceNumberRepository } from '../../domain/VoiceNumberRepository';
import { PostgresVoiceNumberRepository } from '../../infrastructure/persistence/VoiceNumberRepository';
import type { RuntimeVoiceChannelClient } from '../../infrastructure/RuntimeVoiceChannelClient';
import { mintVoiceJobToken } from '../../infrastructure/voiceJobToken';

export class LiveKitWebhookController {
  private readonly repo: VoiceNumberRepository;

  constructor(
    private readonly deps: { db: Database; dispatch: AgentDispatchClient; receiver: WebhookReceiver; channelClient: RuntimeVoiceChannelClient },
  ) {
    this.repo = new PostgresVoiceNumberRepository(deps.db);
  }

  webhook = async (req: Request, res: Response): Promise<void> => {
    // server.ts captures rawBody for this path inside express.json({verify}).
    // WebhookReceiver.receive expects a string body.
    const rawBody = req.rawBody?.toString('utf8') ?? '';
    let event;
    try {
      event = await this.deps.receiver.receive(rawBody, req.get('Authorization'));
    } catch {
      res.status(401).end();
      return;
    }

    // The SIP participant (and its sip.* attributes) is only set on
    // participant_* / track_* events — never on room_started. Drive routing off
    // participant_joined so the dialed number is actually available.
    if (event.event !== 'participant_joined') {
      res.status(200).end();
      return;
    }

    const attrs = event.participant?.attributes ?? {};
    const calledNumber = attrs['sip.trunkPhoneNumber'];
    if (!calledNumber) {
      res.status(200).end(); // not a SIP/phone participant we route
      return;
    }

    // D-VOICE-31: resolve the dialed number → workspace + default agent via the
    // NON-RLS routing index. This SELECT runs before any workspace context
    // exists (the e164 IS the discriminator); routing it through the FORCE-RLS
    // voice_number table would return 0 rows with no GUC bound.
    const route = await this.repo.resolveInboundRouting(calledNumber);
    if (!route) {
      res.status(200).end(); // unknown number; ignore
      return;
    }

    const { workspace_id, default_agent_id, voice_number_id } = route;

    // Kill-switch enforcement on inbound calls — paused workspace MUST NOT
    // dispatch an agent, MUST NOT write the call row, MUST NOT open a LiveKit
    // room. 200 to LiveKit (so it doesn't retry the webhook); the call simply
    // doesn't progress past the SIP trunk. Symmetric to the route-layer gate
    // on operator-initiated voice mutations.
    const ks = await getKillswitch(this.deps.db, workspace_id);
    if (ks?.paused) {
      res.status(200).end();
      return;
    }

    const assignedAgentId = default_agent_id ?? (await this.resolveReceptionAgent(workspace_id));
    const room = event.room?.name ?? '';
    const caller = attrs['sip.phoneNumber'] ?? null; // the inbound SIP caller (E.164)
    const sipCallId = attrs['sip.callID'] ?? room;
    const callId = randomUUID(); // the workspace.call row id (telephony ledger)

    // V-07: a number with no default agent (and no reception default — D-VOICE-15
    // unbuilt) would otherwise dispatch the worker with agentId:null → the worker
    // throws on missing metadata → the caller hears dead air. Record the call as
    // 'failed' and DO NOT dispatch a doomed worker.
    const status = assignedAgentId ? 'ringing' : 'failed';

    // V-08: dispatch EXACTLY once per call. `participant_joined` re-fires on webhook
    // retry + rejoin; the prior code INSERT-ON-CONFLICT-DO-NOTHING'd the row but
    // dispatched unconditionally → a second voice-worker piled into the room
    // (double STT/TTS/LLM bill + overlapping audio). RETURNING id tells us whether
    // THIS event actually inserted the row; we only dispatch on the first insert.
    const inserted = await this.deps.db.runInWorkspace({ workspaceId: workspace_id }, async () => {
      const r = await this.deps.db.query(
        `INSERT INTO workspace.call
           (id, workspace_id, voice_number_id, direction, provider, external_call_sid,
            livekit_room, from_number, to_number, status, assigned_agent_id, started_at)
         VALUES ($1, $2, $3, 'inbound', 'livekit', $4, $5, $6, $7, $9, $8, NOW())
         ON CONFLICT (workspace_id, external_call_sid) DO NOTHING
         RETURNING id`,
        [
          callId,
          workspace_id,
          voice_number_id,
          sipCallId,
          room,
          caller,
          calledNumber,
          assignedAgentId,
          status,
        ],
      );
      return (r.rowCount ?? 0) > 0;
    });

    // Re-fired / redelivered webhook for a call we already handled → no-op (no
    // second dispatch). 200 so LiveKit stops retrying.
    if (!inserted) {
      res.status(200).end();
      return;
    }

    // V-07: recorded as 'failed' above; nothing to dispatch (no agent).
    if (!assignedAgentId) {
      res.status(200).end();
      return;
    }

    // D-VOICE-34 — materialize the real grp. channel (sidebar + transcript) BEFORE dispatch, so the
    // call routes through the channel like a browser room. Idempotent on the SIP call id, so a second
    // participant_joined resolves to the same channel. Falls back to the call id if runtime-api is
    // unreachable (the call still connects — channel is a UX layer). Needs both an agent + a caller.
    let channelId: string = callId;
    if (caller) {
      const ensured = await this.deps.channelClient.ensureChannel({
        workspaceId: workspace_id,
        agentId: assignedAgentId,
        peerE164: caller,
        direction: 'inbound',
        callKey: sipCallId,
      });
      if (ensured) channelId = ensured;
    }

    // V-01/V-02/V-05: bind a per-job token to THIS (workspace, channel, agent) so the
    // worker can only act for this call. The worker forwards it; it no longer holds the
    // signing key or trusts the request body.
    const jobToken = mintVoiceJobToken({ workspaceId: workspace_id, channelId, agentId: assignedAgentId });

    await this.deps.dispatch.createDispatch(room, 'voice-worker', {
      // participantId/Name diarize the SIP caller in the transcript (the relay attributes voice turns
      // to it); they match the channel's voice:<e164> human member.
      metadata: JSON.stringify({
        workspaceId: workspace_id,
        channelId,
        agentId: assignedAgentId,
        token: jobToken,
        ...(caller ? { participantId: `voice:${caller}`, participantName: caller } : {}),
      }),
    });

    res.status(200).end();
  };

  private async resolveReceptionAgent(workspaceId: string): Promise<string | null> {
    // PR1: nullable fallback; PR3 enforces NOT NULL + Nomik default.
    // reception_agent_id arrives in migration 134 (PR3) — read defensively so
    // PR1 compiles + runs before that column exists.
    const r = await this.deps.db.runInWorkspace({ workspaceId }, async () =>
      this.deps.db.query<{ reception_agent_id: string | null }>(
        `SELECT NULL::uuid AS reception_agent_id`,
      ),
    );
    return r.rows[0]?.reception_agent_id ?? null;
  }
}
