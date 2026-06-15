// 🟡 INFRASTRUCTURE LAYER — Bridge consumer for agent→channel replies over JetStream INBOX_STREAM.
//
// Per-workspace JS consumer (account-scoped, filter `t.*.agents.inbox.channel.>`). When an agent's
// in-container worker publishes a reply via `t.<ws>.agents.inbox.channel.<channelId>`, this consumer
// captures it and forwards to the handler (gateway's handleAgentChannelReply — channel resolution,
// killswitch, mention resolution, DM-vs-channel routing, cascade-budget gating, durable persist).
//
// AUDIT-4 (WORKFLOW-RUNNER-NATS-ISOLATION §13): SAFE-BY-DESIGN. Runs on NatsConnectionProvider's
// per-account connection so `t.*` is NOT a cross-tenant leak — the account physically carries only
// this workspace's `t.<wsId>.agents.*` subjects. The `t.*` prefix is intentional: JetStream
// `filter_subject` is IMMUTABLE after consumer creation, so tightening it on a live broker would
// require delete+recreate of every relay consumer for zero security gain. Tightening to
// `t.<wsId>.` remains a cosmetic cleanup for a fresh-stream migration.
//
// Carved out of NatsAgentMessagingGateway per MESSAGING-INFRASTRUCTURE-CLEANUP.md §7 G-MSG-E2.

import { DeliverPolicy } from 'nats';
import { parseSubject } from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import { consumeJetStream, type ConsumerHandle } from './consumeJetStream';
import { operatorContext } from './operatorContext';
import { SYSTEM_BOARD_SENDER } from '../../domain/messaging/Board';

import { INBOX_STREAM } from './agentStreams';

export interface AgentChannelReplyOpts {
  rootId?: string;
  broadcast?: boolean;
  runId?: string;
  traceId?: string;
  messageId?: string;
  inboundThreadId?: string;
  widget?: unknown;
  structuredMentions?: ReadonlyArray<string>;
  // MESSAGE-CORRECTION-SPEC — id of a prior message this agent reply corrects; forwarded to the
  // persisted ChatMessage so the UI links them. Routing is unchanged (a correction is a normal message).
  correctsId?: string;
  // next-UX P1 (S1) — the agent turn's scoping request + acting principal, riding the reply
  // envelope (asTools stamps both — never model-settable). The gateway CLAMPS the hint
  // (clampAudience: agent may scope only to itself + the acting principal) before stamping.
  audienceHint?: unknown;
  actingPrincipalId?: string;
  // 🧭 AUTO MODEL ROUTING — model + reasoning effort the producing turn ran on, forwarded onto the
  // persisted ChatMessage so the chat history shows which model wrote each reply. Display-only.
  model?: string;
  effort?: string;
}

export type AgentChannelReplyHandler = (
  channelId: string,
  from: string,
  content: string,
  opts: AgentChannelReplyOpts,
) => Promise<void>;

export class ChannelRelayConsumer {
  /** Per-workspace consumer handles so stop() can drain in-flight messages
   *  before the NATS connection closes. Closes F7 (SIGTERM mid-handler can
   *  ack-then-die or die-before-ack). */
  private readonly handles = new Map<string, ConsumerHandle>();

  constructor(private readonly handleReply: AgentChannelReplyHandler) {}

  async attach(ws: WorkspaceNats): Promise<void> {
    const sc = ws.sc;
    const handle = await consumeJetStream({
      ws,
      stream: INBOX_STREAM,
      durable: 'bridge_channel_relay',
      filterSubject: 't.*.agents.inbox.channel.>',
      deliverPolicy: DeliverPolicy.All,
      label: 'channelRelay',
      handleMessage: async (m) => {
        const parsed = parseSubject(m.subject);
        if (!parsed || parsed.type !== 'inbox') return;
        const inbound = JSON.parse(sc.decode(m.data));
        const channelId = String(inbound.to ?? '').slice('channel.'.length);
        // Thread is carried as an explicit payload field (not a subject suffix) so the channelId
        // stays clean — see AGENT-THREADING-DESIGN.md §5.3.
        const thread = inbound.thread ? String(inbound.thread) : undefined;
        if (!channelId) return;
        // Background loop — no human operator. Pin the workspaceId so subject builders +
        // request-path helpers (gateway wsId() / KV accessors) land on THIS workspace's account.
        // Forward inbound.runId/traceId/id/threadId so the persisted ChannelMessage carries:
        //   - runId    → exact trace binding (AGENT-TURN-AND-ORDERING.md §4) — was DROPPED here
        //                before, forcing client-side FIFO that misbinds under concurrent turns
        //   - traceId  → Q4 cross-hop trace propagation
        //   - id       → worker-emitted id so live and durable copies match
        //   - threadId → worker tid, drives per-thread tracker snapshot
        // MENTIONS-PROTOCOL D-MEN-3 — agent's send_message structured `mentions` rides on the
        // inbox envelope; forward to handleReply so the resolver merges them in.
        const inboundMentions = Array.isArray(inbound.mentions)
          ? inbound.mentions.filter((t: unknown) => typeof t === 'string') as string[]
          : undefined;
        await operatorContext.run(
          { principalId: SYSTEM_BOARD_SENDER, principalName: SYSTEM_BOARD_SENDER, workspaceId: parsed.wsId },
          () => this.handleReply(channelId, String(inbound.from ?? ''), String(inbound.content ?? ''), {
            rootId: thread,
            broadcast: !!inbound.broadcast,
            runId: inbound.runId ? String(inbound.runId) : undefined,
            traceId: inbound.traceId ? String(inbound.traceId) : undefined,
            messageId: inbound.id ? String(inbound.id) : undefined,
            inboundThreadId: inbound.threadId ? String(inbound.threadId) : undefined,
            widget: (inbound as { widget?: unknown }).widget,
            structuredMentions: inboundMentions,
            correctsId: inbound.correctsId ? String(inbound.correctsId) : undefined, // MESSAGE-CORRECTION-SPEC
            audienceHint: (inbound as { audienceHint?: unknown }).audienceHint, // next-UX P1 (S1)
            actingPrincipalId: inbound.actingPrincipalId ? String(inbound.actingPrincipalId) : undefined,
            // 🧭 AUTO MODEL ROUTING — carry the producing model + effort onto the persisted message.
            model: (inbound as { model?: string }).model ? String((inbound as { model?: string }).model) : undefined,
            effort: (inbound as { effort?: string }).effort ? String((inbound as { effort?: string }).effort) : undefined,
          }),
        );
      },
    });
    this.handles.set(ws.workspaceId, handle);
  }

  /** Graceful drain — stops every per-workspace consumer iterator and waits
   *  for in-flight handlers to complete (ack/nak/DLQ lands). Idempotent. */
  async stop(): Promise<void> {
    const all = Array.from(this.handles.values());
    this.handles.clear();
    await Promise.allSettled(all.map((h) => h.stop()));
  }
}
