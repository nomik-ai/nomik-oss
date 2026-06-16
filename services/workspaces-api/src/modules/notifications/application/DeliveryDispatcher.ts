// 🔵 APPLICATION — out-of-band delivery dispatcher (NOTIFICATION-ENGINE.md §1).
//
// Runs right after the WS8 inbox row is persisted. For each recipient it reads the
// per-class channel pref, decides whether push/email ALSO fire (in-app is always
// the row itself), mints a single-use action token for approval-class notifs, and
// hands the payload to accounts-api over s2s.
//
// Quiet hours are NOT re-checked here: `listFanoutTargets` already excludes users
// whose current time is inside their window (unless high/critical), so anyone we
// reach is eligible. Two phases by design:
//   • prepare() — DB work (prefs + token mint). MUST run inside the workspace RLS
//     context (the module's ingest already wraps it) so getPrefs sees the GUC.
//   • send() — pure network fan-out. Called AFTER the txn so a slow push provider
//     never holds a PG connection. Best-effort: the inbox row already landed.

import { randomUUID } from 'node:crypto';
import type { Logger } from 'winston';
import type { EventEnvelope } from '@nomik/platform/events';
import type { NotificationRepository } from '../domain/NotificationRepository';
import type { OutOfBandChannel } from '../domain/types';
import type { Rendered } from '../domain/render';
import type { NotificationActionGrantRepository } from '../infrastructure/NotificationActionGrantRepository';

// What we POST to accounts-api /v1/internal/_s2s/notify/deliver per recipient.
export interface DeliverPayload {
  userId: string;
  notification: {
    id: string;
    workspaceId: string;
    /** Per-delivery nonce — distinguishes the ORIGINAL delivery from a later
     *  snooze/reminder re-delivery of the SAME row, so the email idempotency key
     *  (which embeds it) doesn't swallow the reminder as a 24h replay. */
    deliveryId: string;
    eventType: string;
    class: string;
    title: string;
    body?: string;
    priority: string;
    channels: OutOfBandChannel[];
    deepLink?: string;
    tag?: string;
    actions?: { action: string; title: string }[];
    actionToken?: string;
  };
}

// The s2s delivery call (Container injects one bound to the accounts-api URL +
// s2sFetch). Soft-fails internally — never throws into the ingest path.
export type NotifyDeliverFn = (payload: DeliverPayload) => Promise<void>;

export interface Recipient {
  userId: string;
  notificationId: string;
}

const ACTION_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h — matches push TTL ceiling

function field<T = unknown>(p: unknown, key: string): T | undefined {
  return p && typeof p === 'object' ? ((p as Record<string, unknown>)[key] as T) : undefined;
}

// Per-class channel pref → which OOB channels fire. 'none'/'inapp' suppress OOB;
// undefined falls to the engine default (push on for judgment notifications), so
// cross-device push works out of the box without per-user setup.
function oobChannelsFor(perClassPref: string | undefined): OutOfBandChannel[] {
  switch (perClassPref) {
    case 'none':
    case 'inapp':
      return [];
    case 'push':
      return ['push'];
    case 'email':
      return ['email'];
    default:
      return ['push'];
  }
}

export class DeliveryDispatcher {
  constructor(
    private readonly repo: NotificationRepository,
    private readonly grants: NotificationActionGrantRepository,
    private readonly deliver: NotifyDeliverFn,
    private readonly logger: Logger,
  ) {}

  /** DB phase — inside the workspace RLS context. Returns the OOB payloads to send. */
  async prepare(
    workspaceId: string,
    event: EventEnvelope,
    payload: unknown,
    rendered: Rendered,
    recipients: Recipient[],
  ): Promise<DeliverPayload[]> {
    if (recipients.length === 0) return [];

    const approvalId = field<string>(payload, 'approvalId') ?? null;
    const channelId = field<string>(payload, 'channelId') ?? null;
    // An explicit payload.deepLink (agent.notice — the notify_operator tool / workflow
    // `notify` step chose where the operator should land) WINS; otherwise derive one from
    // the event type. Carries into the push payload `url` + the email "Open in Nomik" link.
    const deepLink = field<string>(payload, 'deepLink') ?? this.deepLinkFor(event.type, approvalId, channelId);
    const tag = `${event.class}:${approvalId ?? channelId ?? event.type}`.slice(0, 64);
    const isApproval = event.class === 'approval' && Boolean(approvalId);

    const out: DeliverPayload[] = [];
    for (const r of recipients) {
      const prefs = await this.repo.getPrefs(workspaceId, r.userId);
      const channels = oobChannelsFor(prefs.perClass[event.class]);
      if (channels.length === 0) continue; // in-app only for this user

      let actionToken: string | undefined;
      let actions: { action: string; title: string }[] | undefined;
      if (isApproval && approvalId) {
        try {
          actionToken = await this.grants.mint({
            workspaceId,
            userId: r.userId,
            notificationId: r.notificationId,
            approvalId,
            allowedActions: ['approve', 'deny'],
            ttlMs: ACTION_TOKEN_TTL_MS,
          });
          actions = [
            { action: 'approve', title: 'Approve' },
            { action: 'deny', title: 'Deny' },
          ];
        } catch (err: unknown) {
          // Token mint failed — still deliver, just without inline actions (click
          // opens the app to decide). Never block delivery on the grant write.
          this.logger.warn?.('dispatcher: action-token mint failed', {
            approvalId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      out.push({
        userId: r.userId,
        notification: {
          id: r.notificationId,
          workspaceId,
          deliveryId: randomUUID(),
          eventType: event.type,
          class: event.class,
          title: rendered.title,
          body: rendered.body,
          priority: event.priority,
          channels,
          deepLink,
          tag,
          actions,
          actionToken,
        },
      });
    }
    return out;
  }

  /** Network phase — fan out concurrently, best-effort. Safe to call un-awaited. */
  async send(deliveries: DeliverPayload[]): Promise<void> {
    if (deliveries.length === 0) return;
    await Promise.allSettled(deliveries.map((d) => this.deliver(d)));
  }

  private deepLinkFor(eventType: string, approvalId: string | null, channelId: string | null): string | undefined {
    if (approvalId) return `/?approval=${encodeURIComponent(approvalId)}`;
    if (eventType.startsWith('connector.') || eventType === 'hire.blocked') return '/manage/connectors';
    if (channelId) return `/?channel=${encodeURIComponent(channelId)}`;
    return undefined;
  }
}
