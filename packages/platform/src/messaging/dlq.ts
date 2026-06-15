// Dead-letter queue (DLQ) helper for JetStream durable consumers.
//
// Why: every durable consumer that uses NATS defaults has unlimited
// `max_deliver` — a poison message (parse failure, unrecoverable handler bug,
// schema drift) loops every `ack_wait` seconds forever, burning broker
// memory + handler CPU + (for LLM agents) Anthropic billing on retries.
//
// SOTA pattern: classify each handler outcome as one of three:
//   • ok        → ack the message, move on
//   • transient → nak with backoff (broker redelivers; bounded by max_deliver)
//   • poison    → publish a DLQ envelope on `t.<ws>.dlq.<durable>.<tail>`,
//                  ack so the consumer moves on. An operator (or a dedicated
//                  DLQ subscriber) can inspect/replay/discard.
//
// This module ships only the helper. Consumer wiring (poison/transient
// detection + classifier) is the caller's responsibility — every consumer's
// handler shape is different.
//
// Wire format: the DLQ envelope is a JSON object the broker stores verbatim.
// It's intentionally schema-light so a future investigator can grep for it
// without consulting a registry.

import type { JsMsg, JetStreamClient } from 'nats';
import { StringCodec, headers as natsHeaders } from 'nats';

/** Throw `RetryableError` from a handler to signal "transient infra failure —
 *  nak with backoff so the broker redelivers later". The broker's
 *  `max_deliver` bound prevents an infinite retry loop. */
export class RetryableError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 5_000) {
    super(message);
    this.name = 'RetryableError';
    this.retryAfterMs = retryAfterMs;
  }
}

/** Throw `PoisonError` from a handler to signal "this message will NEVER
 *  process successfully — DLQ it now". Consumer publishes the DLQ envelope
 *  and acks. */
export class PoisonError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'PoisonError';
    this.reason = reason;
  }
}

const sc = StringCodec();

export interface DlqPublishOptions {
  /** JetStream client for the originating workspace's account. */
  js: JetStreamClient;
  /** Workspace id — used to namespace the DLQ subject. */
  workspaceId: string;
  /** Durable consumer name that's giving up on this message (e.g. `bridge_channel_relay`). */
  durable: string;
  /** Original message being dead-lettered. */
  msg: JsMsg;
  /** Why we're DLQing — message from PoisonError, redelivery cap, or schema check. */
  reason: string;
  /** Optional structured cause (Error) for forensics. Stringified into headers. */
  cause?: unknown;
}

/** Tail suffix derived from the message's original subject. We strip the
 *  `t.<wsId>.` prefix (since the DLQ subject already namespaces by ws) and
 *  the leading dot. Falls back to 'unknown' on a subject we can't parse. */
function deriveTail(subject: string, workspaceId: string): string {
  const prefix = `t.${workspaceId}.`;
  if (subject.startsWith(prefix)) {
    return subject.slice(prefix.length).replace(/\./g, '_') || 'unknown';
  }
  // Subject didn't follow the tenant prefix shape — keep it but sanitize.
  return subject.replace(/\./g, '_') || 'unknown';
}

/** Publish a DLQ envelope on `t.<ws>.dlq.<durable>.<tail>`. The caller still
 *  has to `m.ack()` after this resolves — DLQ does NOT auto-ack. Any failure
 *  here is logged at the caller's discretion (we re-throw so the caller can
 *  decide between ack vs nak after a DLQ publish failure).
 *
 *  Returns the published subject on success for tracing/logging. */
export async function publishToDlq(opts: DlqPublishOptions): Promise<string> {
  const tail = deriveTail(opts.msg.subject, opts.workspaceId);
  const subject = `t.${opts.workspaceId}.dlq.${opts.durable}.${tail}`;

  const envelope = {
    schemaVersion: 1,
    dlq: {
      originalSubject: opts.msg.subject,
      durable: opts.durable,
      workspaceId: opts.workspaceId,
      deliveries: opts.msg.info.redeliveryCount,
      streamSequence: opts.msg.info.streamSequence,
      reason: opts.reason,
      cause: opts.cause instanceof Error
        ? { message: opts.cause.message, name: opts.cause.name, stack: opts.cause.stack?.split('\n').slice(0, 5).join('\n') }
        : opts.cause === undefined ? null : String(opts.cause),
      dlqAt: new Date().toISOString(),
    },
    // Preserve the original payload as base64 so a replayer can reconstruct
    // the message bit-exact. Binary-safe.
    payloadB64: Buffer.from(opts.msg.data).toString('base64'),
  };

  const h = natsHeaders();
  h.set('Nomik-DLQ-Original-Subject', opts.msg.subject);
  h.set('Nomik-DLQ-Durable', opts.durable);
  h.set('Nomik-DLQ-Deliveries', String(opts.msg.info.redeliveryCount));
  h.set('Nomik-DLQ-Reason', opts.reason.slice(0, 256));

  await opts.js.publish(subject, sc.encode(JSON.stringify(envelope)), { headers: h });
  return subject;
}

/** Ensure the workspace's AGENT_DLQ stream exists. Idempotent. Caller's
 *  responsibility to run this once per workspace (typically at the same
 *  bootstrap step that creates AGENT_MESSAGES / AGENT_INBOX). */
export async function ensureDlqStream(
  jsm: import('nats').JetStreamManager,
  workspaceId: string,
  logger?: { info?: (msg: string, meta?: unknown) => void; warn?: (msg: string, meta?: unknown) => void },
): Promise<void> {
  const { StorageType, DiscardPolicy } = await import('nats');
  const streamName = 'AGENT_DLQ';
  try {
    await jsm.streams.add({
      name: streamName,
      subjects: [`t.${workspaceId}.dlq.>`],
      storage: StorageType.File,
      max_age: 30 * 24 * 60 * 60 * 1e9, // 30 days in ns
      max_bytes: 1024 * 1024 * 1024,    // 1 GiB
      discard: DiscardPolicy.Old,
    });
    logger?.info?.('DLQ stream created', { stream: streamName, workspaceId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/already exists|stream.*exists/i.test(msg)) return; // idempotent
    logger?.warn?.('DLQ stream creation failed', { workspaceId, error: msg });
    // Don't throw — consumers can still nak/ack without DLQ; the DLQ helper
    // will fail at publish-time which the caller observes.
  }
}
