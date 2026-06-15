// 🟡 INFRASTRUCTURE LAYER — Self-healing dead-letter drain for the per-workspace AGENT_DLQ stream.
//
// Closes the "DLQ is a black hole" gap WITH SELF-HEALING (not just a visible failure). Every durable
// consumer (channelRelay, inboxIngest, board, hire) publishes to `t.<ws>.dlq.<durable>.<tail>` when a
// message exhausts its redelivery budget (consumeJetStream — see its backstop). A permanently-failed
// CHANNEL reply was previously Sentry-observable but invisible to the human AND the agent (which had
// already been told "Sent" off the optimistic AGENT_INBOX ack).
//
// SELF-HEAL (primary): for a dead-lettered channel reply (durable `bridge_channel_relay`) this
// consumer RE-INJECTS the original inbox envelope onto its source subject so the normal
// ChannelRelayConsumer reprocesses it with a FRESH redelivery budget. The transient cause (a pg
// recycle / brief outage) has usually cleared by now, so the message lands on its own — the platform
// recovers itself, no operator, no agent resend. A fresh JetStream `msgID` on the re-inject bypasses
// the AGENT_INBOX dedup window (a same-msgID re-publish would no-op); the envelope's OWN `id` is
// preserved, so the transcript write + peer-wake dedup (keyed by that id) still prevent duplicates if
// a prior attempt partially landed. ChannelRelay reads only known fields, so the `_dlqReplayAttempt`
// counter we stamp never reaches the transcript.
//
// BOUNDED: the counter rides the envelope (survives into the next dead-letter's payload), capped at
// MAX_SELF_HEAL_REPLAYS. A genuinely-poison message (a deterministic bug, not a transient blip) stops
// re-injecting after the cap and falls back to a visible `delivery_failed` system row — the last
// resort so the loss is never silent, and the agent sees it on its next turn and can resend. The DLQ
// envelope is retained 30 days for operator forensics either way.
//
// LOOP SAFETY: the handler NEVER throws — it try/catches everything and returns normally, so
// consumeJetStream always acks it. A throw here would itself DLQ to `t.<ws>.dlq.dlq_drain.*`, which
// this very consumer's filter matches → an infinite drain loop. The `dlq_drain` self-guard below is
// belt-and-suspenders for the same reason.

import { DeliverPolicy } from 'nats';
import { createLogger, jsPublishWithTrace } from '@nomik/platform';
import type { WorkspaceNats } from './NatsConnectionProvider';
import { consumeJetStream, type ConsumerHandle } from './consumeJetStream';
import { operatorContext } from './operatorContext';
import { SYSTEM_BOARD_SENDER } from '../../domain/messaging/Board';
import { DLQ_STREAM } from './agentStreams';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'dlqDrain' });

/** The durable that owns a dead-lettered CHANNEL reply (see ChannelRelayConsumer). */
const CHANNEL_RELAY_DURABLE = 'bridge_channel_relay';
const SELF_DURABLE = 'dlq_drain';
/** Marker in an inbox subject (`t.<ws>.agents.inbox.channel.<channelId>`) before the channelId.
 *  Split (not `.`-tokenize) because a channelId carries dots (`grp.<uuid>`, `dm.<a>.<b>`). */
const INBOX_CHANNEL_MARKER = '.agents.inbox.channel.';
/** Max self-heal re-injections before a channel reply is treated as poison and surfaced. Each
 *  re-injection grants a fresh ChannelRelay redelivery budget (~35s with exponential backoff), so
 *  N=5 covers roughly ~3min of outage on top of the original budget before giving up. */
const MAX_SELF_HEAL_REPLAYS = 5;
/** Re-injection counter stamped on the inbox envelope. Rides into the next dead-letter's payload so
 *  the bound survives across drain cycles WITHOUT external state. ChannelRelay ignores it. */
const REPLAY_ATTEMPT_FIELD = '_dlqReplayAttempt';

/** Surface a permanently-undeliverable channel reply (self-heal exhausted). Runs inside the
 *  workspace's operator context so the gateway's publishSystem lands on the right account. */
export type ChannelDeliveryFailureHandler = (
  channelId: string,
  detail: { from: string; reason: string; attempts: number },
) => Promise<void>;

export class DlqDrainConsumer {
  /** Per-workspace consumer handles so stop() drains in-flight before the connection closes. */
  private readonly handles = new Map<string, ConsumerHandle>();

  constructor(private readonly onChannelFailure: ChannelDeliveryFailureHandler) {}

  async attach(ws: WorkspaceNats): Promise<void> {
    const sc = ws.sc;
    const js = ws.jetstream(); // for self-heal re-injection back onto the inbox subject
    const handle = await consumeJetStream({
      ws,
      stream: DLQ_STREAM,
      durable: SELF_DURABLE,
      // AGENT_DLQ is provisioned per-account with a literal-wsId subject (`t.<ws>.dlq.>`), so the
      // filter is literal too (a `t.*` filter would be a superset of the stream subjects).
      filterSubject: `t.${ws.workspaceId}.dlq.>`,
      // Skip the historical backlog on first creation — re-injecting / surfacing 30-day-old failures
      // would be wrong. The durable resumes from its ack cursor across restarts.
      deliverPolicy: DeliverPolicy.New,
      label: 'dlqDrain',
      handleMessage: async (m) => {
        // NEVER throw — see LOOP SAFETY in the file header. All failures are logged + the message is
        // acked (by consumeJetStream on normal return).
        try {
          const env = JSON.parse(sc.decode(m.data)) as {
            dlq?: { durable?: string; originalSubject?: string; reason?: string; workspaceId?: string };
            payloadB64?: string;
          };
          const durable = String(env?.dlq?.durable ?? '');
          if (durable === SELF_DURABLE) return; // self-guard: never re-process our own (impossible) dead-letter

          if (durable !== CHANNEL_RELAY_DURABLE) {
            // Non-channel dead-letter — has its own truth store (PG/KV) + already Sentry'd. Park for
            // operator replay from the 30-day DLQ; not a user-facing channel loss.
            logger.error('dlqDrain: non-channel dead-letter parked for operator replay', {
              durable, originalSubject: env?.dlq?.originalSubject, reason: env?.dlq?.reason,
            });
            return;
          }

          const wsId = String(env?.dlq?.workspaceId ?? '');
          const originalSubject = String(env?.dlq?.originalSubject ?? '');
          const channelId = originalSubject.split(INBOX_CHANNEL_MARKER)[1] ?? '';
          if (!wsId || !channelId || !originalSubject) {
            logger.error('dlqDrain: channel dead-letter missing wsId/subject — cannot heal or surface', {
              wsId, channelId, originalSubject,
            });
            return;
          }

          // Decode the FULL original inbox envelope so we can re-inject it verbatim.
          let orig: Record<string, unknown> | null = null;
          try {
            orig = JSON.parse(Buffer.from(String(env.payloadB64 ?? ''), 'base64').toString('utf8')) as Record<string, unknown>;
          } catch { orig = null; }

          const attempt = Number(orig?.[REPLAY_ATTEMPT_FIELD] ?? 0);

          // ── SELF-HEAL (primary path) ──────────────────────────────────────────────────────────
          if (orig && attempt < MAX_SELF_HEAL_REPLAYS) {
            const next = attempt + 1;
            const replayEnv = { ...orig, [REPLAY_ATTEMPT_FIELD]: next };
            // Fresh msgID → bypass the AGENT_INBOX dedup window (a same-msgID re-publish would no-op).
            const msgId = `dlqreplay:${String(orig.id ?? channelId)}:${next}`;
            try {
              await jsPublishWithTrace(js, originalSubject, sc.encode(JSON.stringify(replayEnv)), { msgID: msgId });
              logger.warn('dlqDrain: re-injected dead-lettered channel reply for self-heal', {
                wsId, channelId, attempt: next, max: MAX_SELF_HEAL_REPLAYS, reason: env?.dlq?.reason,
              });
              return; // acked — the re-injected copy now carries the recovery
            } catch (reErr) {
              // Re-inject publish failed (NATS unavailable) — fall through to surface so the loss is
              // at least visible; the DLQ envelope is retained 30 days for operator replay.
              logger.error('dlqDrain: self-heal re-inject failed — surfacing instead', {
                wsId, channelId, err: reErr instanceof Error ? reErr.message : String(reErr),
              });
            }
          }

          // ── LAST RESORT (self-heal exhausted = poison, or re-inject unavailable) ───────────────
          const from = String(orig?.['from'] ?? '');
          const reason = String(env?.dlq?.reason ?? 'delivery exhausted retries');
          await operatorContext.run(
            { principalId: SYSTEM_BOARD_SENDER, principalName: SYSTEM_BOARD_SENDER, workspaceId: wsId },
            () => this.onChannelFailure(channelId, { from, reason, attempts: attempt }),
          );
          logger.error('dlqDrain: self-heal exhausted — surfaced delivery_failed', {
            wsId, channelId, from, attempts: attempt, reason,
          });
        } catch (err) {
          // Acking (normal return) is intentional — a parse/surface failure must not loop the drain.
          logger.error('dlqDrain: failed to process DLQ envelope (acking to avoid a drain loop)', {
            err: err instanceof Error ? err.message : String(err),
          });
        }
      },
    });
    this.handles.set(ws.workspaceId, handle);
  }

  /** Graceful drain — stops every per-workspace consumer iterator and waits for in-flight handlers.
   *  Idempotent. */
  async stop(): Promise<void> {
    const all = Array.from(this.handles.values());
    this.handles.clear();
    await Promise.allSettled(all.map((h) => h.stop()));
  }
}
