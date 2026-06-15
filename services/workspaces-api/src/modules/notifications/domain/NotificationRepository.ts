// 🟢 DOMAIN LAYER — notifications persistence contract (W9 repo-interface extraction).
//
// `PostgresNotificationRepository` (infrastructure) implements it; the consumer
// (NotificationsModule) types its `repo` property as THIS interface. Pure TS — no
// pg/express. EventClass/EventPriority come from the shared platform events vocab.

import type { EventClass, EventPriority } from '@nomik/platform/events';
import type { NotificationInsert, NotificationPrefs, NotificationRow, NotificationStatus } from './types';

export interface NotificationRepository {
  /** Dedupe-aware insert. Returns the row if NEW, null if ON CONFLICT skipped it. */
  insert(n: NotificationInsert): Promise<NotificationRow | null>;
  /** Inbox query — newest first; optionally filter to unread only. */
  list(userId: string, opts?: { unread?: boolean; limit?: number }): Promise<NotificationRow[]>;
  setStatus(id: string, userId: string, status: NotificationStatus, snoozedUntil?: string): Promise<NotificationRow | null>;
  /** Atomically flip every snoozed row whose snoozed_until has passed back to
   *  unread (the reminder fired) and RETURN them so the caller can re-deliver.
   *  Atomic UPDATE...RETURNING means exactly one scheduler instance gets each row
   *  (the second sees status≠snoozed). Runs in the caller's workspace RLS context. */
  flipDueSnoozedToUnread(): Promise<NotificationRow[]>;
  /** Returns the user's prefs row, or a default-shaped object if none exists. */
  getPrefs(workspaceId: string, userId: string): Promise<NotificationPrefs>;
  upsertPrefs(p: NotificationPrefs): Promise<NotificationPrefs>;
  /** Resolves the fan-out target user ids for one (workspace, event-class, priority). */
  listFanoutTargets(
    workspaceId: string,
    eventClass: EventClass,
    priority: EventPriority,
  ): Promise<string[]>;
}
