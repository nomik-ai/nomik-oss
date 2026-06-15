// 🟡 INFRASTRUCTURE — durable JetStream stream for automation rule firings.
//
// Tier 1.1 follow-up. AutomationRunner.emitFired publishes
// `t.<wsId>.automations.<ruleId>.fired` when a rule matches. Without a
// stream listening on those subjects, a missing or restarting broker
// subscriber loses the firing — and the connector action never executes.
//
// This helper ensures a JetStream stream per workspace account that
// captures every matching publish to disk. ConnectorActionBroker reads via
// a durable pull consumer with explicit ack, so a broker crash leaves
// un-acked messages in the stream for replay on next start.
//
// Sizing mirrors CONNECTOR_EVENTS (see events-stream.ts):
//   - max_age 14 days — covers operator debugging + replay window
//   - max_bytes 256 MiB — firing envelopes are typically <10 KiB
//   - storage File — survives process restarts
//   - DiscardPolicy.Old — never blocks the producer

import { DiscardPolicy, RetentionPolicy, StorageType, type NatsConnection } from 'nats';
import type { Logger } from 'winston';

export const AUTOMATIONS_STREAM = 'AUTOMATION_FIRINGS';
export const AUTOMATIONS_SUBJECT_PATTERN = 't.*.automations.>';
export const AUTOMATIONS_MAX_AGE_NS = 14 * 24 * 60 * 60 * 1_000_000_000;
export const AUTOMATIONS_MAX_BYTES = 256 * 1024 * 1024;

/** Idempotent: creates the stream on first call; updates subjects on drift.
 *  Tolerates "already exists" without raising. Returns true on success,
 *  false when JetStream isn't available on this connection — the caller
 *  can degrade to core-publish-only (best-effort, no broker durability). */
export async function ensureAutomationsStream(
  nc: NatsConnection,
  logger?: Logger,
): Promise<boolean> {
  let jsm;
  try {
    jsm = await nc.jetstreamManager();
  } catch (err: any) {
    logger?.warn?.('automations-stream: JetStream unavailable; firings non-durable', {
      error: err?.message || String(err),
    });
    return false;
  }

  try {
    await jsm.streams.add({
      name: AUTOMATIONS_STREAM,
      subjects: [AUTOMATIONS_SUBJECT_PATTERN],
      retention: RetentionPolicy.Limits,
      discard: DiscardPolicy.Old,
      storage: StorageType.File,
      max_age: AUTOMATIONS_MAX_AGE_NS,
      max_bytes: AUTOMATIONS_MAX_BYTES,
    });
    logger?.info?.('automations-stream: created', { name: AUTOMATIONS_STREAM });
  } catch {
    // Already exists — reapply config in case an older incarnation drifted.
    try {
      await jsm.streams.update(AUTOMATIONS_STREAM, {
        subjects: [AUTOMATIONS_SUBJECT_PATTERN],
        max_age: AUTOMATIONS_MAX_AGE_NS,
        max_bytes: AUTOMATIONS_MAX_BYTES,
      });
    } catch (err: any) {
      logger?.warn?.('automations-stream: update failed', {
        error: err?.message || String(err),
      });
    }
  }
  return true;
}
