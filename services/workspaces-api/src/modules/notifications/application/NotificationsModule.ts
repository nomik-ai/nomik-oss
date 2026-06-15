// 🟢 APPLICATION LAYER - WS8 module wiring + ingest path + digest scheduler.
//
// One entry point for the rest of workspaces-api: construct once, plug the
// router and the scheduler. Producers (NATS subscribers later) call
// `ingestEvent` — the classifier decides persist Y/N, the repo fans out to
// every human member with dedupe.
//
// Day-1 ingest is a programmatic call (the test exercises this directly); a
// NATS subscriber adapter sits on top in a follow-up commit without changing
// this surface.

import { Database } from '@nomik/platform';
import type { EventEnvelope } from '@nomik/platform/events';
import type { Logger } from 'winston';
import { PostgresNotificationRepository } from '../infrastructure/PostgresNotificationRepository';
import type { NotificationRepository } from '../domain/NotificationRepository';
import { DigestComposer } from './DigestComposer';
import { classify } from '../domain/classifier';
import { render } from '../domain/render';
import type { NotificationRow } from '../domain/types';
import type { DeliveryDispatcher, DeliverPayload, Recipient } from './DeliveryDispatcher';
import type { NotificationLiveHub } from './NotificationLiveHub';

export interface IngestResult {
  classified: ReturnType<typeof classify>;
  inserted: number; // # of NEW notification rows (dedupe-skipped don't count)
  skippedExisting: number;
  fannedOutTo: number;
}

// Producers can name explicit recipients via `payload.notifyUserIds` (a mention
// targets the mentioned human; a channel invite targets the invitee) — distinct
// from the default "fan to every member". Returns null when absent ⇒ full fan-out.
function targetUserIds(payload: unknown): Set<string> | null {
  if (payload && typeof payload === 'object' && 'notifyUserIds' in payload) {
    const v = (payload as { notifyUserIds?: unknown }).notifyUserIds;
    if (Array.isArray(v)) {
      const ids = v.filter((x): x is string => typeof x === 'string' && x.length > 0);
      if (ids.length > 0) return new Set(ids);
    }
  }
  return null;
}

export class NotificationsModule {
  readonly repo: NotificationRepository;
  readonly composer: DigestComposer;

  constructor(
    private readonly db: Database,
    private readonly logger: Logger,
    // Optional out-of-band delivery (push + email). Absent in dev/CI/tests that
    // construct the module with just (db, logger) — then notifications are in-app
    // only. The Container injects a dispatcher wired to accounts-api over s2s.
    private readonly dispatcher?: DeliveryDispatcher,
    // Optional live hub — fires a "refetch" ping to the user's open SSE stream
    // connections after an insert, making the in-app inbox live for every user.
    private readonly liveHub?: NotificationLiveHub,
  ) {
    this.repo = new PostgresNotificationRepository(db);
    this.composer = new DigestComposer(db);
  }

  // The single funnel for events → inbox. Producers send the envelope (+ the
  // typed payload if they have it — the NATS subscriber forwards `event.payload`
  // from a parseEvent'd message). Module owns classification + fan-out + dedupe.
  async ingestEvent(event: EventEnvelope, eventRef: string, payload?: unknown): Promise<IngestResult> {
    const decision = classify(event);
    if (!decision.persist) {
      this.logger.debug?.('notification: drop event', { type: event.type, reason: decision.reason });
      return { classified: decision, inserted: 0, skippedExisting: 0, fannedOutTo: 0 };
    }

    const { title, body } = render(event, payload);

    // Fan out to the workspace's human members WHO HAVEN'T MUTED this class.
    // RLS context is set for the entire fan-out so each insert respects the policy.
    // The dispatcher's DB phase (prefs + token mint) runs INSIDE this context; the
    // network fan-out fires after, so a slow push provider never holds a PG conn.
    const { result, deliveries, recipientUserIds } = await this.db.runInWorkspace({ workspaceId: event.workspaceId }, async () => {
      const allTargets = await this.repo.listFanoutTargets(
        event.workspaceId,
        event.class,
        event.priority
      );
      // TARGETED fan-out — when the producer names specific recipients
      // (payload.notifyUserIds, e.g. a chat @mention or a channel invite), deliver
      // ONLY to them rather than every workspace member. Still intersected with the
      // class/mute/quiet-filtered set above, so a muted user is never force-notified.
      const targeted = targetUserIds(payload);
      const userIds = targeted ? allTargets.filter((u) => targeted.has(u)) : allTargets;
      let inserted = 0;
      let skippedExisting = 0;
      const recipients: Recipient[] = [];
      for (const userId of userIds) {
        const row = await this.repo.insert({
          workspaceId: event.workspaceId,
          userId,
          class: event.class,
          eventRef,
          eventType: event.type,
          title,
          body,
          priority: event.priority,
          needsJudgment: event.needs_judgment,
        });
        if (row) {
          inserted++;
          recipients.push({ userId, notificationId: row.id });
        } else {
          skippedExisting++;
        }
      }
      let prepared: DeliverPayload[] = [];
      if (this.dispatcher && recipients.length > 0) {
        prepared = await this.dispatcher.prepare(event.workspaceId, event, payload, { title, body }, recipients);
      }
      return {
        result: { classified: decision, inserted, skippedExisting, fannedOutTo: userIds.length },
        deliveries: prepared,
        recipientUserIds: recipients.map((r) => r.userId),
      };
    });

    // Live in-app — ping every recipient's open stream connections so the bell +
    // panel update instantly for ALL users (not just push-subscribed ones). Pure
    // "refetch" signal; the authorized read happens on the client.
    if (this.liveHub && recipientUserIds.length > 0) {
      this.liveHub.notify(event.workspaceId, recipientUserIds);
    }

    // Out-of-band delivery (push + email) AFTER the txn — best-effort; the durable
    // in-app inbox row already landed, so a delivery hiccup never loses the signal.
    if (this.dispatcher && deliveries.length > 0) {
      void this.dispatcher.send(deliveries).catch((err) =>
        this.logger.warn?.('notifications: out-of-band delivery failed', {
          type: event.type,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return result;
  }

  // Reminder wake (NOTIFICATION-ENGINE §8) — flip every snoozed row whose time has
  // passed back to unread and RE-DELIVER it (push + in-app), so a snoozed approval
  // buzzes again at the chosen time like a calendar reminder. The atomic flip is
  // exactly-once across scheduler instances. The event is reconstructed FROM THE ROW:
  // approval-class rows store {approvalId} in the body (render.ts), so the dispatcher
  // re-deep-links AND mints a FRESH action token on the reminder (the original 24h
  // grant has expired by then). Caller wraps the workspace; we set RLS here so the
  // flip + prefs reads see the GUC.
  async redeliverDueSnoozed(workspaceId: string): Promise<{ woken: number }> {
    const { woken, deliveries } = await this.db.runInWorkspace({ workspaceId }, async () => {
      const rows = await this.repo.flipDueSnoozedToUnread();
      let prepared: DeliverPayload[] = [];
      if (this.dispatcher && rows.length > 0) {
        for (const row of rows) {
          let payload: unknown = {};
          if (row.body && row.body.trimStart().startsWith('{')) {
            try { payload = JSON.parse(row.body); } catch { payload = {}; }
          }
          const event: EventEnvelope = {
            type: row.eventType,
            class: row.class,
            workspaceId,
            actor: { type: 'system', id: 'reminder' },
            needs_judgment: row.needsJudgment,
            priority: row.priority,
            emittedAt: new Date().toISOString(),
          };
          const out = await this.dispatcher.prepare(
            workspaceId,
            event,
            payload,
            { title: row.title, body: row.body ?? undefined },
            [{ userId: row.userId, notificationId: row.id }],
          );
          prepared.push(...out);
        }
      }
      return { woken: rows.length, deliveries: prepared };
    });
    if (this.dispatcher && deliveries.length > 0) {
      void this.dispatcher.send(deliveries).catch((err) =>
        this.logger.warn?.('notifications: snooze re-delivery failed', {
          workspaceId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    return { woken };
  }

  // Runs the digest for one workspace: compose data → phrase → post to #general
  // via runtime-api. The HTTP /v1/digests/run route calls this; the scheduler
  // also calls it for each daily-8am workspace.
  async runDigest(workspaceId: string, bearerToken: string): Promise<{ data: Awaited<ReturnType<DigestComposer['compose']>>; posted: Awaited<ReturnType<DigestComposer['post']>> }> {
    const data = await this.db.runInWorkspace({ workspaceId }, () =>
      this.composer.compose(workspaceId)
    );
    const text = this.composer.phrase(data);
    const posted = await this.composer.post(workspaceId, text, bearerToken);
    return { data, posted };
  }

  // Inbox + prefs surface used by the controllers. Same workspace RLS context
  // is set by the route's workspaceContext middleware — we don't double-wrap.
  async listInbox(userId: string, opts: { unread?: boolean; limit?: number }): Promise<NotificationRow[]> {
    return this.repo.list(userId, opts);
  }
}
