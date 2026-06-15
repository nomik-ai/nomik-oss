// 🔴 PRESENTATION LAYER — voice brain-relay, CHANNEL-ROUTED (WS5-VOICE-CHANNEL-MEDIA §5.3).
//
// A voice/video room IS a real channel. The spoken conversation flows THROUGH the
// channel transcript (D-VOICE-32), not a private inbox/reply subject:
//
//   STT turn → gateway.postToChannel(from=<caller>)   ──► transcript row ("You: …")
//                                                       └─► channel delivers to the agent member
//   agent replies to the channel (normal turn)          ──► transcript row ("Agent: …")
//                                                       └─► relay streams that reply back as SSE
//                                                            → voice-worker → Cartesia TTS → audio
//
// So the transcript is the source of truth and you can READ the spoken exchange as
// chat; STT/TTS are just the audio I/O on it. The voice-worker carries no NATS creds
// and authenticates with one static service token (requireServiceAuth('voice-worker')).
//
// wsId() inside the gateway reads operatorContext (ALS), so the whole turn runs inside
// operatorContext.run({workspaceId}) — kept alive (a Promise) for the turn's duration so
// the subscribe/post resolve the right workspace account.

import { Router, type Request, type Response } from 'express';
import { requireServiceAuth, ApiResponse, type Database, type ServiceAuthedRequest } from '@nomik/platform';
import { operatorContext } from '../../infrastructure/messaging/operatorContext';
import type { AgentMessagingAppService } from '../../application/services/AgentMessagingAppService';

const ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const TURN_TIMEOUT_MS = 60_000;

// V-15/V-27 — camera-frame guardrails. Validate the worker-supplied frame before it
// enters the system: a bad type or oversized payload is DROPPED (the turn proceeds
// text-only) rather than failing the call. The 900KB base64 cap also keeps the inbox
// message under NATS's 1MB default max payload (a downscaled frame is ~40-110KB).
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const MAX_IMAGE_B64_BYTES = 900_000;

function extractTurnImage(body: unknown): { media_type: string; data: string } | undefined {
  const img = (body as { image?: unknown } | null | undefined)?.image as { media_type?: unknown; data?: unknown } | undefined;
  if (!img || typeof img.media_type !== 'string' || typeof img.data !== 'string') return undefined;
  if (!ALLOWED_IMAGE_TYPES.has(img.media_type) || img.data.length === 0 || img.data.length > MAX_IMAGE_B64_BYTES) return undefined;
  return { media_type: img.media_type, data: img.data };
}

export function createVoiceS2sRoutes(messaging: AgentMessagingAppService, db: Database): Router {
  const router = Router();
  router.use(requireServiceAuth('voice-worker'));

  // POST /api/sandbox/_s2s/voice/turn — relay one caller turn THROUGH the channel.
  // Auth: the workspaceId/channelId/agentId are taken from the VERIFIED per-job
  // token's bound claims (minted by workspaces-api at dispatch), NOT the request
  // body (V-01/V-05) — a worker can only drive the (workspace, channel, agent) the
  // control plane scoped its token to. The body carries only DATA: participantId?,
  // participantName?, text, image?.
  router.post('/turn', async (req: Request, res: Response) => {
    const claims = (req as ServiceAuthedRequest).servicePrincipal?.claims ?? {};
    const workspaceId = typeof claims.workspaceId === 'string' ? claims.workspaceId : '';
    const channelId = typeof claims.channelId === 'string' ? claims.channelId : '';
    // Two modes, both from the VERIFIED token claims (never the body):
    //  • agentId PRESENT  → 1:1 (SIP/inbound phone call): @mention that agent, await its reply.
    //  • agentId ABSENT   → CHANNEL room (in-app voice): post plainly, the channel responder
    //    policy decides who answers (like text chat) — so a stale URL agentId can't dead-end it.
    const agentId = typeof claims.agentId === 'string' && claims.agentId ? claims.agentId : '';
    for (const [k, v] of Object.entries({ workspaceId, channelId })) {
      if (!v || !ID_RE.test(v)) {
        res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, `token missing/invalid ${k} claim`, req.path));
        return;
      }
    }
    if (agentId && !ID_RE.test(agentId)) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'token invalid agentId claim', req.path));
      return;
    }
    const participantId: string = req.body?.participantId || channelId;
    // The caller's real display name (forwarded from RoomController via the worker). Falls
    // back to "Voice caller" only for callers with no name (e.g. an inbound SIP phone leg).
    const participantName: string =
      typeof req.body?.participantName === 'string' && req.body.participantName.trim()
        ? req.body.participantName.trim()
        : 'Voice caller';
    const text: string = typeof req.body?.text === 'string' ? req.body.text : '';
    if (!text.trim()) {
      res.status(400).json(ApiResponse.problemDetails('empty-turn', 'Bad Request', 400, 'text is required', req.path));
      return;
    }
    // V-15: the camera frame for THIS turn (validated; dropped if bad/oversized).
    const image = extractTurnImage(req.body);
    if (!messaging.isReady()) {
      res.status(503).json(ApiResponse.problemDetails('messaging-unavailable', 'Service Unavailable', 503, 'agent messaging transport not connected', req.path));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    let finished = false;
    const send = (obj: unknown) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* socket closed */ } };

    await operatorContext.run(
      { principalId: participantId, principalName: participantName, workspaceId },
      async () => {
        // Resolve which agents may answer this turn.
        //  • 1:1 (agentId present, SIP) → exactly that agent — deterministic, the original
        //    inbound-call behavior (we @mention it below).
        //  • CHANNEL room (no agentId) → every agent member; the responder policy picks among
        //    them when we post plainly. We fail FAST on an agentless room so it can't hang the
        //    full turn timeout — which is what a stale single-agent URL used to do.
        let matchAgents: Set<string>;
        if (agentId) {
          matchAgents = new Set([agentId]);
        } else {
          const channel = await db
            .runInWorkspace({ workspaceId }, () => messaging.getChannel(channelId))
            .catch(() => null);
          matchAgents = new Set(
            ((channel as { members?: Array<{ id: string; kind: string }> } | null)?.members ?? [])
              .filter((m) => m.kind === 'agent')
              .map((m) => m.id),
          );
          if (matchAgents.size === 0) {
            send({ error: 'no agent in this room is online' });
            send({ done: true });
            try { res.end(); } catch { /* */ }
            return;
          }
        }

        await new Promise<void>((resolve) => {
          let unsubChannel: () => void = () => {};
          let unsubActivity: () => void = () => {};
          // D-RFS-1: streamed the reply token-by-token off the activity tap? If so the committed
          // channel message is just the terminal ({done}); if not (Gemini / dropped deltas) we
          // speak the whole committed reply as a one-shot fallback. The committed text always lands.
          let streamedAny = false;
          // Multi-agent rooms: more than one agent may answer a fresh post. To keep TTS coherent we
          // LOCK the turn to the FIRST agent that produces output (delta or commit) and speak only it;
          // others are ignored for this turn. 1:1 (agentId) pre-locks to the named agent.
          let lockedAgent: string | null = agentId || null;
          const finish = (delta?: string): void => {
            if (finished) return;
            finished = true;
            if (delta) send({ delta });
            send({ done: true });
            try { unsubChannel(); } catch { /* */ }
            try { unsubActivity(); } catch { /* */ }
            try { res.end(); } catch { /* */ }
            resolve();
          };

          // Token streaming (D-RFS-1): tap the CHANNEL activity feed (assistant_delta from ANY agent
          // in the room — each line carries its `agent` id) and forward each fragment as SSE {delta}
          // the instant the engine emits it → voice-worker → Cartesia speaks ~450ms in. Locked to the
          // first responder so two agents can't interleave their speech.
          try {
            unsubActivity = messaging.subscribeChannelActivity(workspaceId, channelId, (line) => {
              if (finished) return;
              let ev: { event?: string; text?: string; agent?: string };
              try { ev = JSON.parse(line) as typeof ev; } catch { return; }
              if (ev.event !== 'assistant_delta' || typeof ev.text !== 'string' || !ev.text) return;
              const from = typeof ev.agent === 'string' ? ev.agent : '';
              if (!matchAgents.has(from)) return;
              if (lockedAgent && from !== lockedAgent) return; // another agent — ignore once locked
              lockedAgent = from;
              streamedAny = true;
              send({ delta: ev.text });
            });
          } catch { /* activity tap is optional — the committed reply still finalizes the turn */ }

          // Subscribe BEFORE posting so we never miss the reply. The first NON-system message from a
          // matched agent (the locked one, once locked) = its committed reply → terminal for this turn.
          try {
            unsubChannel = messaging.subscribeChannel(workspaceId, channelId, (_id, m) => {
              if (finished) return;
              const cm = m as { kind?: string; from?: string; content?: string };
              const from = typeof cm.from === 'string' ? cm.from : '';
              if (cm.kind === 'system' || !matchAgents.has(from)) return;
              if (lockedAgent && from !== lockedAgent) return; // a different agent replied — wait for the locked one
              if (typeof cm.content !== 'string' || !cm.content.trim()) return;
              lockedAgent = from;
              // Streamed already → just close ({done}); otherwise speak the whole reply (fallback).
              finish(streamedAny ? undefined : cm.content);
            });
          } catch (e) {
            send({ error: String((e as Error)?.message || e) });
            return finish();
          }

          // Register the caller as a human so the gateway classifies the post, then post the STT
          // turn to the channel. 1:1 (SIP) @mentions the bound agent for DETERMINISTIC delivery;
          // the channel room posts plainly so the responder policy picks who answers (like text
          // chat). Run inside db.runInWorkspace — the fan-out's recipient resolution queries
          // `agent.agents` and needs a workspace-scoped client (without it: "Client was closed",
          // recipientCount:0, agent never hears the turn).
          messaging.recordHuman(participantId, participantName);
          db.runInWorkspace({ workspaceId }, () =>
            messaging.postToChannel(channelId, text, participantId, {
              ...(agentId ? { structuredMentions: [agentId] } : {}),
              via: 'voice',
              ...(image ? { image } : {}),
            }),
          ).catch((e) => {
            send({ error: `postToChannel failed: ${String((e as Error)?.message || e)}` });
            finish();
          });

          const timer = setTimeout(() => finish(), TURN_TIMEOUT_MS);
          req.on('close', () => { clearTimeout(timer); finish(); });
        });
      },
    );
  });

  // POST /api/sandbox/_s2s/voice/interrupt — barge-in → cancel the in-flight turn.
  // Scope from the VERIFIED token claims, never the body (no cross-tenant turn-kill):
  //  • 1:1 (agentId) → cancel that agent (the SIP call's recipient).
  //  • channel room (no agentId) → cancel EVERY agent member (we don't track which one is
  //    mid-reply across requests; cancel is idempotent / a no-op for idle agents).
  router.post('/interrupt', async (req: Request, res: Response) => {
    const claims = (req as ServiceAuthedRequest).servicePrincipal?.claims ?? {};
    const workspaceId = typeof claims.workspaceId === 'string' ? claims.workspaceId : '';
    const channelId = typeof claims.channelId === 'string' ? claims.channelId : '';
    const agentId = typeof claims.agentId === 'string' && claims.agentId ? claims.agentId : '';
    if (!workspaceId || !ID_RE.test(workspaceId)) {
      res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'token missing/invalid workspaceId claim', req.path));
      return;
    }
    try {
      if (agentId) {
        if (!ID_RE.test(agentId)) {
          res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'token invalid agentId claim', req.path));
          return;
        }
        await messaging.cancel(agentId);
      } else {
        if (!channelId || !ID_RE.test(channelId)) {
          res.status(403).json(ApiResponse.problemDetails('forbidden', 'Forbidden', 403, 'token missing/invalid channelId claim', req.path));
          return;
        }
        let agentIds: string[] = [];
        await operatorContext.run(
          { principalId: 'voice-interrupt', principalName: 'voice', workspaceId },
          async () => {
            const channel = await db
              .runInWorkspace({ workspaceId }, () => messaging.getChannel(channelId))
              .catch(() => null);
            agentIds = ((channel as { members?: Array<{ id: string; kind: string }> } | null)?.members ?? [])
              .filter((m) => m.kind === 'agent')
              .map((m) => m.id);
          },
        );
        await Promise.all(agentIds.map((id) => messaging.cancel(id).catch(() => { /* best-effort */ })));
      }
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json(ApiResponse.problemDetails('interrupt-failed', 'Internal Server Error', 500, String((e as Error)?.message || e), req.path));
    }
  });

  return router;
}
