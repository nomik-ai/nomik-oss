// Per-WS8 module types. Local to the module — the cross-WS wire contract lives
// in `@nomik/platform/events` (EventEnvelope, EventClass, EventPriority).
// Inbox/prefs rows mirror the DB shape; the routing decision is what the
// classifier produces.

import type { EventClass, EventPriority } from '@nomik/platform/events';

export type NotificationStatus = 'unread' | 'read' | 'snoozed' | 'dismissed';

export interface NotificationRow {
  id: string;
  workspaceId: string;
  userId: string;
  class: EventClass;
  eventRef: string;
  eventType: string;
  title: string;
  body: string | null;
  priority: EventPriority;
  needsJudgment: boolean;
  status: NotificationStatus;
  snoozedUntil: string | null;
  createdAt: string;
  readAt: string | null;
}

// What gets inserted (before id/timestamps/status defaults are applied by PG).
export interface NotificationInsert {
  workspaceId: string;
  userId: string;
  class: EventClass;
  eventRef: string;
  eventType: string;
  title: string;
  body?: string;
  priority: EventPriority;
  needsJudgment: boolean;
}

// Per-class channel routing. `none` = drop; `inapp` = inbox only (always on when
// persisting); `push` = Web Push to every registered device (closed-tab / cross-
// device — NOTIFICATION-ENGINE.md §2); `email` = out-of-band fallback via the
// shared Resend sender. `inapp` is implicit whenever a notification persists; the
// per-class pref + the DeliveryDispatcher decide whether `push`/`email` ALSO fire.
// `slack`/`whatsapp` remain future adapters behind the same DeliveryAdapter seam.
export type DeliveryChannel = 'none' | 'inapp' | 'push' | 'email';

// The out-of-band channels the DeliveryDispatcher can fan a persisted notification
// to (in-app is the inbox row itself, always present). Ordered by immediacy.
export const OUT_OF_BAND_CHANNELS = ['push', 'email'] as const;
export type OutOfBandChannel = (typeof OUT_OF_BAND_CHANNELS)[number];

export interface NotificationPrefs {
  workspaceId: string;
  userId: string;
  perClass: Partial<Record<EventClass, DeliveryChannel>>;
  channels: DeliveryChannel[];
  quietHours: { start: string; end: string; tz: string } | null;
  digestCadence: 'daily-8am' | 'off';
  updatedAt: string;
}

// What the classifier returns for a given event. Persist Y/N only — the per-recipient
// out-of-band channel routing (push/email) is the DeliveryDispatcher's job.
export interface RoutingDecision {
  // Should we persist a notification at all? Routine events with needs_judgment=false
  // → drop (browse-only). Everything else lands in the inbox.
  persist: boolean;
  // Why this decision — surfaces in logs / the test so a misclassification is obvious.
  reason: string;
}
