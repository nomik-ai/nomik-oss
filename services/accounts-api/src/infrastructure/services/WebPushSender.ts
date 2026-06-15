// 🟡 INFRASTRUCTURE — Web Push transport (RFC 8030 + 8291 via the `web-push` lib).
//
// One job: encrypt a JSON payload to a single browser subscription and POST it to
// the provider, classifying the outcome so the caller can prune dead endpoints.
// VAPID identifies us to the push service (Apple/Google/Mozilla) so they accept
// the POST. If VAPID isn't configured (dev without keys) this is a no-op sender —
// `isConfigured()` is false and the delivery use-case skips the push channel.
//
// Battle-tested library over a hand-rolled ECDH+HKDF+AES128GCM stack (project
// doctrine: prefer proven libraries for crypto). web-push is pure JS — no native
// build — so it installs clean across the fleet.

import webpush from 'web-push';
import type { Logger } from 'winston';
import type { PushDevice } from '@domain/entities/PushDevice';

export type PushSendResult = 'ok' | 'gone' | 'error';

// The shape the service worker (public/push-sw.js) decodes. Kept small + PII-lean:
// title/body only (the SW fetches richer detail on click via the deep link), per
// the GDPR-minimal posture already used by the WS8 inbox.
export interface PushPayload {
  title: string;
  body?: string;
  url: string;           // absolute deep link opened on notification click
  notificationId: string;
  workspaceId: string;   // SW sends this as X-Workspace-Id when resolving inline
  class: string;
  priority: string;
  tag?: string;          // replace key — a newer notif with the same tag supersedes
  actions?: { action: string; title: string }[];
  actionToken?: string;  // single-use token the SW posts back to resolve inline
  requireInteraction?: boolean;
}

export class WebPushSender {
  private readonly configured: boolean;

  constructor(
    opts: { publicKey: string; privateKey: string; subject: string },
    private readonly logger: Logger,
  ) {
    const hasKeys = Boolean(opts.publicKey && opts.privateKey);
    if (hasKeys) {
      // subject must be a mailto: or https: URL identifying the sender.
      const subject = opts.subject && /^(mailto:|https:)/.test(opts.subject)
        ? opts.subject
        : 'mailto:support@nomik.ai';
      webpush.setVapidDetails(subject, opts.publicKey, opts.privateKey);
    }
    this.configured = hasKeys;
    if (!hasKeys) {
      this.logger.warn?.('web-push: VAPID keys not configured — push channel disabled (in-app + email still deliver)');
    }
  }

  isConfigured(): boolean {
    return this.configured;
  }

  /** Encrypt + POST to one device. 404/410 ⇒ 'gone' (caller revokes); other
   *  non-2xx / network ⇒ 'error' (caller bumps the failure counter). */
  async send(device: PushDevice, payload: PushPayload): Promise<PushSendResult> {
    if (!this.configured) return 'error';
    if (device.kind !== 'web' || !device.endpoint || !device.p256dh || !device.auth) {
      // Native (ios/android) tokens aren't deliverable via web-push — a future
      // APNs/FCM adapter handles those `kind`s behind the same use-case seam.
      return 'error';
    }
    const urgency = payload.priority === 'critical' || payload.priority === 'high' ? 'high' : 'normal';
    // High-priority interrupts get a longer TTL so a briefly-offline device still
    // catches them on wake; routine ones expire fast to avoid a stale buzz.
    const ttl = urgency === 'high' ? 24 * 60 * 60 : 10 * 60;
    try {
      await webpush.sendNotification(
        { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
        JSON.stringify(payload),
        { TTL: ttl, urgency, topic: payload.tag ? payload.tag.slice(0, 32) : undefined },
      );
      return 'ok';
    } catch (err: unknown) {
      const status = (err as { statusCode?: number })?.statusCode;
      if (status === 404 || status === 410) return 'gone';
      this.logger.warn?.('web-push: send failed', {
        deviceId: device.id,
        status: status ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
      return 'error';
    }
  }
}
