// 🔴 PRESENTATION LAYER — WS5 voice PR1: outbound call (back-compat /v1/calls).
//
//   POST /v1/calls            place outbound (per-workspace trunk) → 202
//   GET  /v1/calls/:id        one
//   GET  /v1/calls            list (status?, agent_id?, direction?)
//
// Outbound uses the number's per-workspace outbound carrier trunk (D-VOICE-10).
// We own the call id; the LiveKit room name is derived from it (ch-<callId>) so
// room↔call is parseable with no lookup. callId becomes channel_id 1:1 at PR2.
//
// Workspace from req.ctx.workspaceId; principalId from req.principal.id. All DB
// work inside db.runInWorkspace (fn takes no client arg).

import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ApiResponse, IDENTITY_ERROR_CODES, type AuthzRequest, type Database } from '@nomik/platform';
import type { SipClient, RoomServiceClient, AgentDispatchClient } from 'livekit-server-sdk';
import type { RuntimeVoiceChannelClient } from '../../infrastructure/RuntimeVoiceChannelClient';
import { mintVoiceJobToken } from '../../infrastructure/voiceJobToken';

const outboundSchema = z.object({
  to: z.string().regex(/^\+\d{10,15}$/),
  from: z.string().regex(/^\+\d{10,15}$/).optional(),
  agent_id: z.string().uuid(),
  voice_number_id: z.string().uuid(),
});

interface CallRow {
  id: string;
  status: string;
  [k: string]: unknown;
}

export class CallController {
  constructor(
    private readonly deps: {
      db: Database;
      sipClient: SipClient;
      roomService: RoomServiceClient;
      dispatch: AgentDispatchClient;
      channelClient: RuntimeVoiceChannelClient;
    },
  ) {}

  place = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = randomUUID();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const parsed = outboundSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json(ApiResponse.validationProblem(parsed.error.message, req.path, [], requestId));
      return;
    }
    const body = parsed.data;
    const workspaceId = req.ctx.workspaceId;
    const principalId = req.principal.id;

    const num = await this.deps.db.runInWorkspace(
      { workspaceId, principalId },
      async () =>
        (
          await this.deps.db.query<{ outbound_trunk_id: string | null; e164: string }>(
            `SELECT outbound_trunk_id, e164 FROM workspace.voice_number
             WHERE id = $1 AND status = 'active'`,
            [body.voice_number_id],
          )
        ).rows[0],
    );
    if (!num?.outbound_trunk_id) {
      res.status(422).json(ApiResponse.problemDetails(
        'voice-no-outbound-trunk',
        'No Outbound Trunk',
        422,
        'No outbound trunk on number',
        req.path,
        { code: IDENTITY_ERROR_CODES.VOICE_NO_OUTBOUND_TRUNK, requestId },
      ));
      return;
    }

    const callId = randomUUID();
    const room = `ch-${callId}`;
    await this.deps.roomService.createRoom({ name: room, emptyTimeout: 30 });

    // D-VOICE-34 — materialize the real grp. channel before dispatch so the outbound call shows in
    // the sidebar with a live transcript. Keyed on callId (outbound has no re-entrant webhook).
    // Falls back to callId if runtime-api is unreachable (the call still places).
    let channelId: string = callId;
    const ensured = await this.deps.channelClient.ensureChannel({
      workspaceId,
      agentId: body.agent_id,
      peerE164: body.to,
      direction: 'outbound',
      callKey: callId,
    });
    if (ensured) channelId = ensured;

    // V-01/V-02/V-05: per-job token bound to (workspace, channel, agent) — the worker
    // forwards it and authorizes off its claims, never the request body.
    const jobToken = mintVoiceJobToken({ workspaceId, channelId, agentId: body.agent_id });
    await this.deps.dispatch.createDispatch(room, 'voice-worker', {
      metadata: JSON.stringify({
        workspaceId,
        channelId,
        agentId: body.agent_id,
        token: jobToken,
        participantId: `voice:${body.to}`,
        participantName: body.to,
      }),
    });
    const sipParticipant = await this.deps.sipClient.createSipParticipant(
      num.outbound_trunk_id,
      body.to,
      room,
      { participantIdentity: `sip-${body.to}`, waitUntilAnswered: false },
    );

    const row = await this.deps.db.runInWorkspace({ workspaceId, principalId }, async () => {
      const r = await this.deps.db.query<CallRow>(
        `INSERT INTO workspace.call
           (id, workspace_id, voice_number_id, direction, provider, external_call_sid,
            livekit_room, from_number, to_number, status, assigned_agent_id, started_at)
         VALUES ($1, $2, $3, 'outbound', 'livekit', $4, $5, $6, $7, 'ringing', $8, NOW())
         RETURNING *`,
        [
          callId,
          workspaceId,
          body.voice_number_id,
          sipParticipant.sipCallId,
          room,
          body.from ?? num.e164,
          body.to,
          body.agent_id,
        ],
      );
      return r.rows[0];
    });

    res.status(202).json(ApiResponse.success({ call_id: row.id, status: 'ringing' }, requestId));
  };

  get = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = randomUUID();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const row = await this.deps.db.runInWorkspace(
      { workspaceId, principalId: req.principal.id },
      async () =>
        (await this.deps.db.query<CallRow>(`SELECT * FROM workspace.call WHERE id = $1`, [req.params.id]))
          .rows[0],
    );
    if (!row) {
      res.status(404).json(ApiResponse.notFoundProblem('call', req.params.id, req.path, requestId));
      return;
    }
    res.status(200).json(ApiResponse.success(row, requestId));
  };

  list = async (req: AuthzRequest, res: Response): Promise<void> => {
    const requestId = randomUUID();
    if (!req.principal || !req.ctx) {
      res.status(401).json(ApiResponse.authenticationProblem(req.path, requestId, IDENTITY_ERROR_CODES.AUTH_REQUIRED));
      return;
    }
    const workspaceId = req.ctx.workspaceId;
    const filters: string[] = ['workspace_id = $1'];
    const args: unknown[] = [workspaceId];
    const q = req.query as Record<string, string | undefined>;
    if (q.status) {
      args.push(q.status);
      filters.push(`status = $${args.length}`);
    }
    if (q.agent_id) {
      args.push(q.agent_id);
      filters.push(`assigned_agent_id = $${args.length}`);
    }
    if (q.direction) {
      args.push(q.direction);
      filters.push(`direction = $${args.length}`);
    }
    const rows = await this.deps.db.runInWorkspace(
      { workspaceId, principalId: req.principal.id },
      async () =>
        (
          await this.deps.db.query<CallRow>(
            `SELECT * FROM workspace.call WHERE ${filters.join(' AND ')}
             ORDER BY started_at DESC NULLS LAST LIMIT 100`,
            args,
          )
        ).rows,
    );
    res.status(200).json(ApiResponse.success(rows, requestId));
  };
}
