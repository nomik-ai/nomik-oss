// 🟡 INFRASTRUCTURE LAYER — Self-service workspace control over per-workspace NATS.
//
// Subject: `subjAnyWsBare('channelctl')`. The MCP agent server publishes a request,
// runtime-api authorizes + dispatches + responds. Authorization is BLAST-RADIUS-SCOPED:
//   • open self-service  — channel_create · request_help · join_channel · list
//   • member/creator     — leave_channel (member) · channel_member_add (member OR lead) ·
//                          channel_member_remove (creator OR lead)
//   • human-only         — channel_archive (IRREVERSIBLE delete; agents get [approval_required])
//   • lead-only          — channel_policy_set
//   • lead or human      — wake_agent · rest (attention mgmt, S4)
//
// "lead" is matched via `STRUCTURE_ROLE_RE` against the roster's roleOf entry — the
// regex pulls from `SQUAD_STRUCTURE_ROLES` env (default `manager|orchestrator|principal|lead`).
//
// Verb vocabulary mirrors AGENT-TOOL-PLANE.md Phase 3 (P1 verb-first sweep) so the action
// name on the wire MATCHES the MCP tool name exactly — no translation layer in
// `mcp-agent-server.channelCtl`. Carved out of NatsAgentMessagingGateway per
// MESSAGING-INFRASTRUCTURE-CLEANUP.md §7 G-MSG-E1.

import { EventEmitter } from 'events';
import { appEnv } from '../config/environment';
import { z } from 'zod';
import {
  subjAnyWsBare,
  parseSubject,
  subj,
  withNatsTrace,
  IDENTITY_ERROR_CODES,
} from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import type { ChannelService } from './ChannelService';
import type { BoardService } from './BoardService';
import type { MessagingControl } from './MessagingControl';
import type { ChannelStore } from './ChannelStore';
import type { RosterRepository } from './RosterRepository';
import { operatorContext } from './operatorContext';
import { SYSTEM_BOARD_SENDER } from '../../domain/messaging/Board';
import type { AgentEvent } from '../../domain/messaging/AgentEvent';
import { onLoopDeath } from './loopDeath';

// `lead` membership for the policy/pipeline gate. Env-tunable so a workspace can
// rename leadership roles without a code change.
const STRUCTURE_ROLE_RE = new RegExp(
  appEnv.squad.structureRoles,
  'i',
);

// Discriminated schema for the 11 channelctl actions (Phase 10 retired `start_pipeline` — sugar
// over `workflow_run` per AGENT-TOOL-PLANE.md §3.8). Validating at parse time:
//   • surfaces protocol drift between mcp-agent-server (publisher) + runtime-api (this consumer)
//     as a structured `bad request` response instead of silent `String(undefined)` bugs
//   • lets the action switch read fields as proper types (no `as string` casts)
//   • makes the wire contract the discriminated union, not implicit per-case requirements
const NonEmpty = z.string().min(1);
// Mirror of domain/messaging/Channel.ts ChannelPolicy as a partial — agents may PATCH any subset.
// Strict enums catch publisher typos at parse time (would silently drift policy semantics otherwise).
const ChannelPolicyPartialSchema = z.object({
  trigger: z.enum(['mention', 'all', 'cascade']).optional(),
  maxFanout: z.number().optional(),
  allowAgentCascade: z.boolean().optional(),
  responder: z.enum(['all', 'lead']).optional(),
  wakeOnMention: z.enum(['lead', 'any']).optional(),
  mentionPolicy: z.enum(['deliver-only', 'auto-add', 'reject']).optional(),
});
const ChannelCtlRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('channel_create'),        from: NonEmpty, title: NonEmpty,
             memberIds: z.array(z.string()).default([]), policy: ChannelPolicyPartialSchema.optional() }),
  z.object({ action: z.literal('channel_member_add'),    from: NonEmpty, channelId: NonEmpty,
             memberIds: z.array(z.string()) }),
  z.object({ action: z.literal('channel_member_remove'), from: NonEmpty, channelId: NonEmpty,
             memberIds: z.array(z.string()) }),
  z.object({ action: z.literal('join_channel'),          from: NonEmpty, channelId: NonEmpty }),
  z.object({ action: z.literal('leave_channel'),         from: NonEmpty, channelId: NonEmpty }),
  z.object({ action: z.literal('channel_archive'),       from: NonEmpty, channelId: NonEmpty }),
  z.object({ action: z.literal('channel_policy_set'),    from: NonEmpty, channelId: NonEmpty,
             policy: ChannelPolicyPartialSchema }),
  z.object({ action: z.literal('request_help'),          from: NonEmpty,
             // opaque payload routed to ChannelService.routeHelp(req, from)
             topic: z.string().optional(), skill: z.string().optional(),
             channelId: z.string().optional() }).passthrough(),
  z.object({ action: z.literal('list'),                  from: NonEmpty }),
  z.object({ action: z.literal('wake_agent'),            from: NonEmpty, target: NonEmpty,
             channelId: z.string().optional(), topic: z.string().optional() }),
  z.object({ action: z.literal('rest'),                  from: NonEmpty, target: NonEmpty,
             channelId: z.string().optional(), topic: z.string().optional() }),
]);
type ChannelCtlRequest = z.infer<typeof ChannelCtlRequestSchema>;

export class ChannelCtlSubscriber {
  constructor(
    private readonly channels: ChannelService,
    private readonly board: BoardService,
    private readonly controlPlane: MessagingControl,
    private readonly store: ChannelStore,
    private readonly roster: RosterRepository,
    private readonly emitter: EventEmitter,
    private readonly isHuman: (id: string) => boolean,
  ) {}

  attach(ws: WorkspaceNats): void {
    const nc = ws.connection();
    const sc = ws.sc;
    const cc = nc.subscribe(subjAnyWsBare('channelctl'));
    (async () => {
      for await (const m of cc) {
        // D-OBS-21 — channel control is request/reply with DB side effects (channel_create,
        // channel_member_add, etc.). Wrap so the agent's MCP-tool turn span captures the work.
        await withNatsTrace(m, 'nats.handle.channelctl', async () => {
          let raw: unknown;
          try { raw = JSON.parse(sc.decode(m.data)); } catch {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: 'bad request: invalid json' })));
            return;
          }
          const parsedReq = ChannelCtlRequestSchema.safeParse(raw);
          if (!parsedReq.success) {
            const issue = parsedReq.error.issues[0];
            const path = issue?.path.join('.') || '<root>';
            m.respond(sc.encode(JSON.stringify({
              ok: false,
              error: `bad request: ${path} — ${issue?.message ?? 'invalid'}`,
            })));
            return;
          }
          const req: ChannelCtlRequest = parsedReq.data;
          // The subject still carries the wsId for parseSubject; inside an account-scoped
          // connection it MUST match this workspace's id.
          const parsedCc = parseSubject(m.subject);
          if (!parsedCc) {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: 'malformed subject' })));
            return;
          }
          const ctlWsId = parsedCc.wsId;
          const from = req.from;
          const isLead = STRUCTURE_ROLE_RE.test(this.roster.roleOf(ctlWsId, from) ?? '');
          const channelIdForGroup = 'channelId' in req ? req.channelId : undefined;
          const grp = channelIdForGroup ? await this.store.getGroup(ctlWsId, channelIdForGroup) : null;
          // Existence BEFORE authorization: a request naming a channelId that doesn't exist is
          // not_found, not denied. The auth gate below fires first when grp is null (isMember /
          // isCreator both false), so a stale/typo'd channel id read as "no permission" and the
          // agent couldn't tell wrong-target from no-access (training incident 2026-05-31). Mirrors
          // the exist-then-auth order already used in AgentMessagingController.getChannel.
          if (channelIdForGroup && !grp) {
            m.respond(sc.encode(JSON.stringify({ ok: false, code: 'not_found', error: `channel ${channelIdForGroup} not found` })));
            return;
          }
          // Destructive-op gate (PROG-2026-06-01-pause-before-consequential-action). channel_archive
          // deletes a channel — IRREVERSIBLE. Enforce the human-in-the-loop at the PLATFORM, not in the
          // persona: a prompt rule degrades under churn (see the follow-through-adherence regression),
          // but this gate can't be diluted. An agent cannot archive directly; it surfaces the request to
          // the operator (or raises approval_request) and a human performs it. Humans pass through.
          // Scoped to channel_archive only — channel_member_remove / channel_policy_set are reversible.
          if (req.action === 'channel_archive' && !this.isHuman(from)) {
            m.respond(sc.encode(JSON.stringify({ ok: false, code: IDENTITY_ERROR_CODES.APPROVAL_REQUIRED,
              error: 'channel_archive deletes a channel (irreversible) — only a human can perform it. Surface this to the operator (or raise approval_request) and let them archive; do not retry.' })));
            return;
          }
          // Removing a HUMAN member is an operator/offboarding action — agents may only remove
          // AGENT members (composeMembers preserves humans by design). Reject fast with a clear
          // code instead of a silent no-op that times out + drives a retry loop (the bug:
          // channel_member_remove on a human never took, so the agent retried 7×). Mirrors the
          // channel_archive human-only gate above.
          if (req.action === 'channel_member_remove' && !this.isHuman(from)
              && (req.memberIds ?? []).some((id) => this.isHuman(id))) {
            m.respond(sc.encode(JSON.stringify({ ok: false, code: 'human_only',
              error: 'channel_member_remove can only remove AGENT members. Removing a HUMAN (offboarding) is an operator action — surface it to the operator (ask_user / approval_request); do not retry.' })));
            return;
          }
          // Classify by isHuman, not persisted `kind`. Self-heals records where an agent was
          // mis-stamped as human by an earlier write-path bug — the corrupted agent gets
          // re-included in agentIds here and is rewritten with the correct kind by
          // ChannelService.composeMembers on the next upsert.
          const agentIds = (grp?.members ?? []).filter((mm) => !this.isHuman(mm.id)).map((mm) => mm.id);
          const isMember = agentIds.includes(from);
          const isCreator = grp?.createdBy === from;
          const ALLOW: Record<ChannelCtlRequest['action'], boolean> = {
            channel_create: true, request_help: true, join_channel: true, // open self-service
            leave_channel: isMember,
            channel_member_add: isMember || isLead,
            channel_member_remove: isCreator || isLead,
            channel_archive: this.isHuman(from), // destructive → human-only (non-humans rejected above with [approval_required])
            channel_policy_set: isLead, // cross-cutting → lead
            list: true, // read-only workspace-wide channel listing — account boundary scopes it to this tenant; role-agnostic per AGENT-TOOL-PLANE §2.3 (any agent may list, MCP gate removed)
            wake_agent: isLead || this.isHuman(from), rest: isLead || this.isHuman(from), // attention mgmt → lead / any human (S4)
          };
          if (!ALLOW[req.action]) {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: `not authorized for "${req.action}"` })));
            return;
          }
          try {
            // Background loop — no human operator. Pin the request's workspaceId so the
            // handlers' wsId() / kv*For(wsId()) calls land on THIS workspace's account.
            const data = await operatorContext.run(
              { principalId: from, principalName: from, workspaceId: ctlWsId },
              async () => {
                switch (req.action) {
                  case 'channel_create':        return await this.channels.createGroup({ title: req.title, memberIds: req.memberIds, policy: req.policy }, from);
                  case 'channel_member_add':    await this.channels.updateChannel(req.channelId, { memberIds: [...new Set([...agentIds, ...req.memberIds])] }); return { ok: true };
                  case 'channel_member_remove': await this.channels.updateChannel(req.channelId, { memberIds: agentIds.filter((id) => !req.memberIds.includes(id)) }); return { ok: true };
                  case 'join_channel':          await this.channels.updateChannel(req.channelId, { memberIds: [...new Set([...agentIds, from])] }); return { ok: true };
                  case 'leave_channel':         await this.channels.updateChannel(req.channelId, { memberIds: agentIds.filter((id) => id !== from) }); return { ok: true };
                  case 'channel_archive':       await this.channels.deleteChannel(req.channelId); return { ok: true };
                  case 'channel_policy_set':    await this.channels.updateChannel(req.channelId, { policy: req.policy }); return { ok: true };
                  case 'request_help':          return await this.channels.routeHelp(req, from);
                  case 'list':                  return { channels: await this.channels.listChannels() };
                  case 'wake_agent':            this.controlPlane.wakeViaControl(req.target, from, ctlWsId); return { ok: true, woke: req.target };
                  case 'rest':                  await this.controlPlane.publishControl(subj(ctlWsId, 'control', req.target), { action: 'standby', from }); return { ok: true, rested: req.target };
                }
              },
            );
            // P10.5: surface the self-org act in the operator's live trace. `list` is a
            // read-only visibility query, not a self-org act — skip it to keep the trace
            // free of noise.
            if (req.action !== 'list') {
              const traceChannelId = 'channelId' in req ? req.channelId : undefined;
              const traceTarget = 'target' in req ? req.target : undefined;
              const traceTopic = 'topic' in req ? req.topic : undefined;
              this.emitter.emit('event', {
                ts: new Date().toISOString(),
                kind: 'orchestration',
                agentId: from,
                channelId: traceChannelId,
                event: req.action,
                detail: { target: traceTarget, topic: traceTopic },
              } as AgentEvent);
            }
            m.respond(sc.encode(JSON.stringify({ ok: true, data })));
          } catch (e) {
            m.respond(sc.encode(JSON.stringify({ ok: false, error: String((e as Error).message) })));
          }
        });
      }
    })().catch(onLoopDeath('channelCtlSubscriber', { wsId: ws.workspaceId }));
  }
}
