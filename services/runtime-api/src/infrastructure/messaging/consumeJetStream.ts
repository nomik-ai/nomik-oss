// 🟡 INFRASTRUCTURE LAYER — Shared JetStream durable-consumer scaffolding.
//
// Extracted out of NatsAgentMessagingGateway's startChannelRelay + startInboxIngest per
// MESSAGING-INFRASTRUCTURE-CLEANUP.md §7 G-MSG-S5. Both sites had byte-equivalent scaffolding:
//
//   1. `consumers.add` with already-exists tolerance + Sentry-on-failure (NOT a silent catch)
//   2. per-message `withNatsTrace` + try / catch / finally
//   3. terminal "iterator died" catch with Sentry + logger.error so a dead consumer is visible
//
// SOTA Phase 3 additions (2026-05-30):
//   • Explicit `ack_wait` (30s) · `max_deliver` (5) · `max_ack_pending` (256) on consumer add
//     so a poison message can't loop forever on NATS defaults (unlimited max_deliver).
//   • Per-message classifier: handler can throw `PoisonError` (→ DLQ + ack,
//     deterministic) or `RetryableError` (→ nak with backoff). Anything else is
//     treated as transient and FAILS SAFE — nak/redeliver bounded by max_deliver,
//     then DLQ at the cap; Sentry-tagged. An unclassified error is NEVER acked:
//     acking a message the handler could not prove is poison silently drops it.
//     (2026-06-14 incident — a transient pg "Client was closed and is not queryable"
//     thrown by a metadata read mid-relay dropped an agent's channel message that the
//     agent had already been told was "Sent".) Durable transcript writes carry a
//     subject-qualified msgID so redelivery dedups instead of duplicating.
//   • `ConsumerHandle.stop()` — graceful drain hook the gateway awaits on
//     SIGTERM, so in-flight handlers complete + acks land before the connection
//     drains.

import * as Sentry from '@sentry/node';
import { AckPolicy, DeliverPolicy, nanos, type JsMsg } from 'nats';
import type { WorkspaceNats } from './NatsConnectionProvider';
import { createLogger, withNatsTrace, PoisonError, RetryableError, publishToDlq } from '@nomik/platform';

const logger = createLogger({ service: 'runtime-api' }).child({ component: 'consumeJetStream' });

/** SOTA defaults per Phase 3 spec. Tunable per call via opts but these are
 *  the right defaults for every durable in this codebase. */
const DEFAULT_ACK_WAIT_MS = 30_000;
const DEFAULT_MAX_DELIVER = 5;
const DEFAULT_MAX_ACK_PENDING = 256;
/** Base backoff for an UNCLASSIFIED handler error's first redelivery. Matches
 *  RetryableError's own default so an unclassified-but-transient error (e.g. a
 *  recycled pg client) recovers on the same cadence as a declared one. */
const DEFAULT_RETRY_BACKOFF_MS = 5_000;
/** Cap on the exponential unclassified-error backoff. `deliveryCount` is 1-based
 *  (nats jsmsg.js: first delivery = 1), and the defensive `>= maxDeliver-1` DLQ
 *  cap fires on delivery 4, so an unclassified error naks on deliveries 1·2·3 with
 *  base·2^(count-1) = 5s→10s→20s (~35s of in-band outage coverage) then
 *  dead-letters — a multi-second PG/NATS blip recovers across the retries instead
 *  of after a single rapid one. (The cap engages only for consumers that raise
 *  maxDeliver, where 2^(count-1) would otherwise exceed 30s.) */
const MAX_RETRY_BACKOFF_MS = 30_000;

export interface ConsumeJetStreamOpts {
  /** WorkspaceNats handle — provides jsm(), jetstream(), wsId, sc. */
  ws: WorkspaceNats;
  stream: string;
  durable: string;
  filterSubject: string;
  /** `.All` replays history (used by channelRelay), `.New` skips it (used by inboxIngest). */
  deliverPolicy: DeliverPolicy;
  /** Identifier used to build the trace span (`nats.handle.<label>`), Sentry tag paths
   *  (`<label>.consumerAdd` / `<label>.process` / `<label>.loop`) and logger error messages. */
  label: string;
  /** Per-message handler. Outcomes:
   *    • returns normally        → ack
   *    • throws PoisonError      → DLQ publish + ack (deterministic — redelivery can't help)
   *    • throws RetryableError   → nak(retryAfterMs)  (broker redelivers; bounded by max_deliver)
   *    • throws anything else    → nak/redeliver, bounded by max_deliver → DLQ at the cap.
   *      FAILS SAFE: an unclassified error is never acked-and-dropped. Make the
   *      handler's durable writes idempotent (msgID dedup) so redelivery is safe.
   */
  handleMessage: (m: JsMsg) => Promise<void>;
  /** Override per-consumer ack_wait. Defaults to DEFAULT_ACK_WAIT_MS (30s). */
  ackWaitMs?: number;
  /** Override per-consumer max_deliver. Defaults to DEFAULT_MAX_DELIVER (5). */
  maxDeliver?: number;
  /** Override per-consumer max_ack_pending. Defaults to DEFAULT_MAX_ACK_PENDING (256). */
  maxAckPending?: number;
}

export interface ConsumerHandle {
  /** Stop the consume loop gracefully:
   *    1. set the stopping flag so no new messages are pulled from the iterator
   *    2. call msgs.stop() to end the for-await loop
   *    3. await every in-flight handler so its ack/nak/DLQ lands before
   *       the caller drains the NATS connection
   *
   *  Idempotent — calling twice is a no-op. After this resolves the iterator
   *  is fully wound down. */
  stop(): Promise<void>;
}

/** Provision a durable JetStream consumer + start its fire-and-forget consume
 *  loop. Returns a ConsumerHandle the caller stores so a clean shutdown awaits
 *  in-flight handlers (closes F7 — was ack-then-die under SIGTERM). */
export async function consumeJetStream(opts: ConsumeJetStreamOpts): Promise<ConsumerHandle> {
  const { ws, stream, durable, filterSubject, deliverPolicy, label, handleMessage } = opts;
  const wsId = ws.workspaceId;
  const jsm = ws.manager();
  const js = ws.jetstream();
  const ackWaitMs = opts.ackWaitMs ?? DEFAULT_ACK_WAIT_MS;
  const maxDeliver = opts.maxDeliver ?? DEFAULT_MAX_DELIVER;
  const maxAckPending = opts.maxAckPending ?? DEFAULT_MAX_ACK_PENDING;

  await jsm.consumers
    .add(stream, {
      durable_name: durable,
      filter_subject: filterSubject,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: deliverPolicy,
      // SOTA tuning (Phase 3): explicit bounds prevent poison loops + cap
      // unbounded redelivery memory pressure. JetStream `nanos` converts ms→ns
      // for the wire format.
      ack_wait: nanos(ackWaitMs),
      max_deliver: maxDeliver,
      max_ack_pending: maxAckPending,
    })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      // Benign: durable retained across restarts. Anything else is fatal to the persistence path —
      // without this consumer the agent's writes stream live to the UI but never reach the stream,
      // so the channel goes empty on hard refresh (B8, 2026-05-28 incident).
      if (/already exists|consumer.*exists/i.test(msg)) return;
      Sentry.captureException(err, { tags: { path: `${label}.consumerAdd`, wsId, durable } });
      logger.error(`${label} consumer add failed (ws=${wsId})`, { err: msg });
    });

  const consumer = await js.consumers.get(stream, durable);
  const msgs = await consumer.consume();

  // SOTA Phase 3: track in-flight handler promises so stop() can await them
  // before the connection drains. Without this, SIGTERM mid-handler can
  // ack-then-die or die-before-ack (F7).
  const inFlight = new Set<Promise<unknown>>();
  let stopping = false;

  (async () => {
    for await (const m of msgs) {
      if (stopping) break;
      const p = withNatsTrace(m, `nats.handle.${label}`, async () => {
        try {
          await handleMessage(m);
          m.ack();
        } catch (err) {
          if (err instanceof PoisonError) {
            // Handler declared this message will NEVER process. DLQ + ack.
            try {
              const subject = await publishToDlq({ js, workspaceId: wsId, durable, msg: m, reason: err.reason, cause: err });
              logger.warn(`${label} DLQ (poison) — published ${subject}`, { wsId, durable, reason: err.reason });
            } catch (dlqErr) {
              // DLQ publish failed; capture but still ack so we don't loop on poison.
              Sentry.captureException(dlqErr, { tags: { path: `${label}.dlqFailed`, wsId, durable } });
              logger.error(`${label} DLQ publish failed (ws=${wsId})`, { err: dlqErr instanceof Error ? dlqErr.message : String(dlqErr) });
            }
            m.ack();
          } else {
            // Transient (RetryableError) OR unclassified — FAIL SAFE: nak so the broker
            // redelivers, bounded by max_deliver, then DLQ at the cap. The unclassified
            // case is the load-bearing fix (2026-06-14 incident): a plain Error from a
            // momentary infra blip — e.g. a pg "Client was closed and is not queryable"
            // while the per-workspace PG client is recycled mid-handler — was previously
            // ACKed here, permanently dropping a message the agent had already been told
            // was "Sent". An at-least-once durable consumer must never discard a message
            // it could not prove is poison. (Durable transcript writes carry a msgID so
            // redelivery dedups instead of duplicating — see publishTranscript.)
            const retryable = err instanceof RetryableError;
            if (!retryable) {
              // Surface the unclassified cause so a genuinely-deterministic failure is
              // visible in Sentry and can be graduated to PoisonError (DLQ-now) at source.
              Sentry.captureException(err, { tags: { path: `${label}.process`, wsId, durable } });
            }
            if (m.info.redeliveryCount >= maxDeliver - 1) {
              // Redelivery budget exhausted — DLQ (observable) rather than loop or drop.
              try {
                const subject = await publishToDlq({
                  js, workspaceId: wsId, durable, msg: m,
                  reason: `${retryable ? 'retryable' : 'unclassified'} cause exhausted max_deliver (${maxDeliver}): ${err instanceof Error ? err.message : String(err)}`,
                  cause: err,
                });
                logger.warn(`${label} DLQ (max_deliver, ${retryable ? 'retryable' : 'unclassified'}) — published ${subject}`, { wsId, durable, deliveries: m.info.redeliveryCount });
              } catch { /* DLQ publish failed — ack as a last resort to avoid an unbounded loop */ }
              m.ack();
            } else {
              // RetryableError honors the caller's explicit backoff; an unclassified error uses an
              // exponential backoff (capped) so a multi-second infra blip recovers across the
              // redelivery budget rather than dead-lettering after one rapid retry. `redeliveryCount`
              // is 1-based (first delivery = 1), so `count-1` makes the first retry the base (5s).
              const backoffMs = retryable
                ? err.retryAfterMs
                : Math.min(DEFAULT_RETRY_BACKOFF_MS * 2 ** (m.info.redeliveryCount - 1), MAX_RETRY_BACKOFF_MS);
              logger.warn(`${label} processing failed — nak+redeliver in ${backoffMs}ms (${retryable ? 'retryable' : 'unclassified'}, ws=${wsId})`, {
                err: err instanceof Error ? err.message : String(err),
                deliveries: m.info.redeliveryCount,
              });
              m.nak(backoffMs);
            }
          }
        }
      });
      inFlight.add(p);
      p.finally(() => inFlight.delete(p));
    }
  })().catch((err: unknown) => {
    // The for-await iterator itself threw — this loop is DEAD until process restart. Per-message
    // errors are already caught above; reaching here means the consumer connection/stream is
    // broken (NATS disconnect after reconnect window, durable removed under us, account drift).
    // Surface loudly so on-call sees the persistence path is down for this workspace.
    if (stopping) return; // expected: we asked it to stop
    Sentry.captureException(err, { tags: { path: `${label}.loop`, wsId, durable } });
    logger.error(`${label} loop terminated (ws=${wsId})`, {
      err: err instanceof Error ? err.message : String(err),
    });
  });

  return {
    async stop() {
      if (stopping) return;
      stopping = true;
      // 1) Tell the consumer iterator to end its for-await loop cleanly.
      try { msgs.stop(); } catch { /* tolerate already-stopped */ }
      // 2) Wait for every in-flight handler to finish (ack/nak/DLQ lands).
      //    allSettled because we don't want one slow handler to block the
      //    others — they already capture their own errors above.
      await Promise.allSettled(Array.from(inFlight));
    },
  };
}
