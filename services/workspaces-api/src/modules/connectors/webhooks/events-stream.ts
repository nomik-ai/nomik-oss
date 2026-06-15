// 🟡 INFRASTRUCTURE — durable JetStream stream for inbound webhook events.
//
// Phase E follow-up A. The receiver in InboundWebhookController publishes
// `t.<wsId>.events.<class>.<kind>` via core nc.publish — fire-and-forget.
// Without a stream listening on those subjects, an unreachable subscriber
// or a transient broker restart drops the event silently.
//
// This helper ensures a JetStream stream that captures every matching
// publish to disk. Once it exists, the receiver's existing publish call
// is durable for free: JetStream stores the message; a pull consumer
// (today: a future AutomationRunner upgrade — Phase E follow-up B) reads
// it at its own pace and acks. Broker restarts replay un-acked messages
// from the file backing.
//
// The stream is per-workspace-account: each workspace's NATS account gets
// its own CONNECTOR_EVENTS stream when its bus attaches. Subjects inside
// the account are still namespaced `t.<wsId>.events.>` for symmetry with
// the publish convention; nothing outside that account can publish or
// subscribe to them.
//
// Sizing (deliberately small + bounded):
//   - max_age 14 days — covers webhook-delivery SLAs on every provider
//     we ship; replay beyond that is the audit log's job, not the stream
//   - max_bytes 256 MiB — typical inbound payloads are <10 KiB, so this
//     holds ~25K events even at the upper bound; DiscardPolicy.Old drops
//     oldest first so we never block the producer
//   - storage File — survives process restarts; memory storage would
//     defeat the durability point

import { DiscardPolicy, RetentionPolicy, StorageType, type NatsConnection } from 'nats';
import type { Logger } from 'winston';

export const EVENTS_STREAM = 'CONNECTOR_EVENTS';
export const EVENTS_SUBJECT_PATTERN = 't.*.events.>';
export const EVENTS_MAX_AGE_NS = 14 * 24 * 60 * 60 * 1_000_000_000;
export const EVENTS_MAX_BYTES = 256 * 1024 * 1024;

/** Idempotent: creates the stream on first call; updates subjects on drift.
 *  Tolerates "already exists" without raising. Returns true on success,
 *  false when JetStream isn't available on this connection (dev broker
 *  started without -js) — the caller can degrade to core-publish-only. */
export async function ensureEventsStream(
  nc: NatsConnection,
  logger?: Logger,
): Promise<boolean> {
  let jsm;
  try {
    jsm = await nc.jetstreamManager();
  } catch (err: any) {
    logger?.warn?.('events-stream: JetStream unavailable; durability disabled', {
      error: err?.message || String(err),
    });
    return false;
  }

  try {
    await jsm.streams.add({
      name: EVENTS_STREAM,
      subjects: [EVENTS_SUBJECT_PATTERN],
      retention: RetentionPolicy.Limits,
      discard: DiscardPolicy.Old,
      storage: StorageType.File,
      max_age: EVENTS_MAX_AGE_NS,
      max_bytes: EVENTS_MAX_BYTES,
    });
    logger?.info?.('events-stream: created', { name: EVENTS_STREAM });
  } catch {
    // Already exists — bring its config back in line in case an older
    // incarnation drifted (e.g. wrong subject pattern from a prior commit).
    try {
      await jsm.streams.update(EVENTS_STREAM, {
        subjects: [EVENTS_SUBJECT_PATTERN],
        max_age: EVENTS_MAX_AGE_NS,
        max_bytes: EVENTS_MAX_BYTES,
      });
    } catch (err: any) {
      logger?.warn?.('events-stream: update failed', {
        error: err?.message || String(err),
      });
    }
  }
  return true;
}
