// 🔵 APPLICATION — fan one persisted notification out to a user's real devices.
//
// Called over s2s by the workspaces-api DeliveryDispatcher AFTER the inbox row is
// written + per-class prefs/quiet-hours are evaluated. accounts-api owns the
// device-level mechanics: which transports, prune dead subs, email fallback. The
// notification plane stays oblivious to endpoints — it just says "deliver this to
// this user, via these channels."
//
// Fallback rule (NOTIFICATION-ENGINE.md §1): email fires when the dispatcher asked
// for it, OR when push was requested but reached ZERO live devices AND the event is
// high/critical — so an interrupt is never silently lost because every tab is shut.

import type { Logger } from 'winston';
import { sendEmail } from '@nomik/platform';
import type { PushDeviceRepository } from '@domain/repositories/PushDeviceRepository';
import type { UserRepository } from '@domain/repositories/UserRepository';
import { WebPushSender, type PushPayload } from '@infrastructure/services/WebPushSender';

export interface DeliverNotificationInput {
  userId: string;
  notification: {
    id: string;
    workspaceId: string;
    /** Per-delivery nonce — keeps the email idempotency key distinct between the
     *  original delivery and a snooze/reminder re-delivery of the same row. */
    deliveryId?: string;
    eventType: string;
    class: string;
    title: string;
    body?: string | null;
    priority: string;
    /** Which out-of-band channels the dispatcher decided to fire. */
    channels: ('push' | 'email')[];
    /** Relative deep link the click should open (e.g. '/?approval=<id>'). */
    deepLink?: string;
    tag?: string;
    actions?: { action: string; title: string }[];
    /** Single-use token the SW posts back to resolve inline (approvals). */
    actionToken?: string;
  };
}

export interface DeliverNotificationResult {
  pushReachable: number;
  pushSent: number;
  pruned: number;
  emailSent: boolean;
}

const FAILURE_REVOKE_THRESHOLD = 5;

export class DeliverNotificationUseCase {
  constructor(
    private readonly devices: PushDeviceRepository,
    private readonly webPush: WebPushSender,
    private readonly users: UserRepository,
    private readonly appUrl: string,
    private readonly replyTo: string,
    private readonly logger: Logger,
  ) {}

  async execute(input: DeliverNotificationInput): Promise<DeliverNotificationResult> {
    const n = input.notification;
    const wantPush = n.channels.includes('push');
    const wantEmail = n.channels.includes('email');
    const absoluteUrl = `${this.appUrl}${n.deepLink ?? '/'}`;
    // Bodies sometimes carry routing JSON (mention channelId, connector kind) — never
    // surface that raw to a human; the title alone is the message in those cases.
    const displayBody =
      n.body && !n.body.trimStart().startsWith('{') ? n.body : undefined;

    let pushReachable = 0;
    let pushSent = 0;
    let pruned = 0;

    if (wantPush && this.webPush.isConfigured()) {
      const live = await this.devices.listLiveForUser(input.userId);
      pushReachable = live.length;
      const payload: PushPayload = {
        title: n.title,
        body: displayBody,
        url: absoluteUrl,
        notificationId: n.id,
        workspaceId: n.workspaceId,
        class: n.class,
        priority: n.priority,
        tag: n.tag,
        actions: n.actions,
        actionToken: n.actionToken,
        requireInteraction: n.priority === 'high' || n.priority === 'critical',
      };
      for (const device of live) {
        // Isolate per device: a transient PG error in the bookkeeping (markSuccess/
        // revoke/markFailure) must NOT abort the fan-out to the remaining devices nor
        // skip the email fallback below. webPush.send itself never throws.
        try {
          const result = await this.webPush.send(device, payload);
          if (result === 'ok') {
            pushSent++;
            await this.devices.markSuccess(device.id);
          } else if (result === 'gone') {
            pruned++;
            await this.devices.revoke(device.id);
          } else {
            const failures = await this.devices.markFailure(device.id);
            if (failures >= FAILURE_REVOKE_THRESHOLD) await this.devices.revoke(device.id);
          }
        } catch (err: unknown) {
          this.logger.warn?.('deliver: device send/bookkeeping failed (continuing)', {
            deviceId: device.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    let emailSent = false;
    const pushMissed = wantPush && pushSent === 0;
    const interrupt = n.priority === 'high' || n.priority === 'critical';
    if (wantEmail || (pushMissed && interrupt)) {
      emailSent = await this.sendEmailFallback(input.userId, n.title, displayBody, absoluteUrl, n.id, n.deliveryId);
    }

    return { pushReachable, pushSent, pruned, emailSent };
  }

  private async sendEmailFallback(
    userId: string,
    title: string,
    body: string | undefined,
    url: string,
    notificationId: string,
    deliveryId?: string,
  ): Promise<boolean> {
    try {
      const user = await this.users.findByIdAny(userId);
      if (!user?.email) return false;
      const lines = [
        body ?? '',
        '',
        `Open in Nomik: ${url}`,
      ].filter((l, i) => l !== '' || i === 1);
      await sendEmail({
        to: user.email,
        subject: title,
        body: lines.join('\n'),
        replyTo: this.replyTo,
        // One email per (notification, user, DELIVERY) — replays of the same delivery
        // within TTL are no-ops, but a snooze/reminder re-delivery (new deliveryId)
        // is NOT swallowed. Falls back to 'orig' when the producer didn't stamp one.
        idempotencyKey: `notif:${notificationId}:${userId}:${deliveryId ?? 'orig'}`,
      });
      return true;
    } catch (err: unknown) {
      this.logger.warn?.('deliver: email fallback failed', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
}
