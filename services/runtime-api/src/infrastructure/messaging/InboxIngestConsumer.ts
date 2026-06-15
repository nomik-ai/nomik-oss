// 🟡 INFRASTRUCTURE LAYER — Workspace-wide inbox tap (agent-authored DM re-emit).
//
// ONE wildcard consumer per workspace account: every inbox subject inside this workspace is captured
// here, and agent-AUTHORED direct messages (agent→human AND agent→agent) are re-emitted to the live +
// durable feed. Each WebSocket receiver filters per-connected viewer, so a multi-owner workspace
// stays correct. This is a read-only TAP — the recipient agent still consumes its own inbox via the
// in-container worker (a separate durable cursor).
//
// What is filtered OUT (and why):
//   • from=channel.<cid> — channel fan-out relays; those go through ChannelRelayConsumer
//   • from=system.*      — system senders shouldn't surface as DMs
//   • from === to        — self-loops
//   • to=channel.<id>    — channel sends (handled by ChannelRelayConsumer, durable persist + emit)
//   • from is human      — operator-authored DMs (the sender already sees their own send)
//
// `to` MUST be reconstructed via `parsed.rest.join('.')` — taking `rest[0]` alone truncates
// multi-token routing targets like `channel.grp.X` to just `'channel'`, which then misclassifies the
// channel reply as a phantom DM to `dm.<from>.channel` (no one subscribes). Found 2026-05-28 during
// D-RFS-2 incident post-mortem.
//
// Carved out of NatsAgentMessagingGateway per MESSAGING-INFRASTRUCTURE-CLEANUP.md §7 G-MSG-E3.

import { DeliverPolicy } from 'nats';
import { subjAnyWs, parseSubject } from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import { consumeJetStream, type ConsumerHandle } from './consumeJetStream';
import { dmChannelId } from '../../domain/messaging/Channel';

import { INBOX_STREAM } from './agentStreams';

export interface InboxIngestEnvelope {
  /** Workspace id parsed off the inbox subject — the per-account NATS connection scopes this,
   *  so it equals the consumer's owning workspace. */
  wsId: string;
  /** DM channel id derived from `dmChannelId(from, to)`. */
  channelId: string;
  from: string;
  /** Reconstructed via `parsed.rest.join('.')` — D-RFS-2 incident bug if truncated to `rest[0]`. */
  to: string;
  /** Worker-emitted thread id if the DM is a threaded reply (stored on `.t.<root>` sub-subject). */
  thread?: string;
  /** Raw decoded inbox envelope. Untyped at the NATS boundary; the handler validates per-field. */
  inbound: Record<string, unknown>;
}

export type InboxIngestHandler = (env: InboxIngestEnvelope) => Promise<void>;

export class InboxIngestConsumer {
  /** Per-workspace consumer handles — see ChannelRelayConsumer for rationale (F7). */
  private readonly handles = new Map<string, ConsumerHandle>();

  constructor(
    private readonly isHuman: (id: string) => boolean,
    private readonly handleAgentDm: InboxIngestHandler,
  ) {}

  async attach(ws: WorkspaceNats): Promise<void> {
    const sc = ws.sc;
    const handle = await consumeJetStream({
      ws,
      stream: INBOX_STREAM,
      durable: 'bridge_inbox_ingest',
      filterSubject: subjAnyWs('inbox'),
      deliverPolicy: DeliverPolicy.New,
      label: 'inboxIngest',
      handleMessage: async (m) => {
        const parsedIn = parseSubject(m.subject);
        if (!parsedIn || parsedIn.type !== 'inbox') return;
        const to = parsedIn.rest.join('.');
        const inbound = JSON.parse(sc.decode(m.data)) as Record<string, unknown>;
        const from = String(inbound.from ?? '');
        const isAgentAuthoredDm =
          !!from && from !== to &&
          !from.startsWith('channel.') && !from.startsWith('system.') &&
          !to.startsWith('channel.') &&
          !this.isHuman(from);
        if (!isAgentAuthoredDm) return;
        const channelId = dmChannelId(from, to);
        const thread = inbound.thread ? String(inbound.thread) : undefined;
        await this.handleAgentDm({
          wsId: parsedIn.wsId,
          channelId,
          from,
          to,
          thread,
          inbound,
        });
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
