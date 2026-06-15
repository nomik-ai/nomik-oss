// 🟢 DOMAIN LAYER — Agenda repository contract (AGENDA-SURFACE.md §2.3).
//
// Three window-bounded fetches; the application-layer AgendaReadModel maps them → AgendaItem,
// applies free-busy masking (eventVisibility), merges, sorts (startsAt,id) and keyset-slices.
// All run under the request's `app.current_workspace` GUC (workspaceContext middleware) so
// FORCEd RLS is the tenant boundary — reads also pass an explicit workspace_id fence.

import type { CalendarEventRow, CalendarEventDetailRow, InternalAgendaRow, GoalDeadlineRow, CalendarEventUpsert } from './types';
import type { BusyInterval } from './freeBusy';

export interface AgendaRepository {
  /** calendar_event rows overlapping [from,to) — the owned provider mirror + native blocks. */
  calendarEventsInWindow(fromIso: string, toIso: string): Promise<CalendarEventRow[]>;

  /**
   * The 4-source internal UNION in [from,to): scheduled workflows (next_run_at), parked runs
   * (wake_at), pending approvals (expires_at), the viewer's snoozed notifications (snoozed_until).
   * `viewerUserId` scopes the per-user notification source (NULL → no reminders).
   */
  internalItemsInWindow(fromIso: string, toIso: string, viewerUserId: string | null): Promise<InternalAgendaRow[]>;

  /**
   * Goals whose charter carries a `deadline` (charter->>'deadline' IS NOT NULL). The raw text is
   * validated/parsed + window-filtered in the read-model (charter is free JSONB — no DB cast).
   */
  goalDeadlines(): Promise<GoalDeadlineRow[]>;

  /** Busy intervals (busy=true, non-cancelled) overlapping [from,to) — for agenda_find_free.
   *  All-day events span their whole day(s); timed events use [starts_at, ends_at]. */
  busyIntervalsInWindow(fromIso: string, toIso: string): Promise<BusyInterval[]>;

  /** IDs of this workspace's PENDING action approvals — the read-model surfaces a `local_overlay`
   *  proposal only while its approval is still in this set (resolved/denied/expired ⇒ auto-hidden,
   *  no clear-hook needed). RLS-scoped via the GUC. */
  pendingApprovalIds(): Promise<string[]>;

  /** The FULL detail of one event (attendees/etag/sync_state/location/organizer/tz) for the §13
   *  detail panel. RLS-scoped; returns null if not found in this workspace. Masking is applied above. */
  eventDetail(eventId: string): Promise<CalendarEventDetailRow | null>;
}

/**
 * A1 mirror write-side (segregated from the read interface — ISP). Implemented by the same
 * PostgresAgendaRepository. Idempotent upsert keyed on (binding_id, provider_calendar_id,
 * provider_event_id) so a re-sync of the same provider event never duplicates a row.
 */
export interface AgendaMirrorRepository {
  upsertSyncedEvent(provider: string, bindingId: string, row: CalendarEventUpsert): Promise<void>;
  /** §2.1/§3 — stamp a held agent proposal onto the event row (intent-preview overlay). The
   *  read-model surfaces it only while `overlay.approvalId` is pending. `overlay=null` clears it. */
  setEventOverlay(
    bindingId: string,
    providerCalendarId: string,
    providerEventId: string,
    overlay: { kind: 'reschedule' | 'cancel'; startsAt?: string | null; endsAt?: string | null; approvalId: string } | null,
  ): Promise<void>;
}

/** One row of `workspace.calendar_source` — the per-binding/per-calendar sync registration the FE
 *  reads to list synced calendars + surface sync health (S3/S4 banners). */
export interface CalendarSourceRow {
  bindingId: string;
  provider: string;
  providerCalendarId: string;
  displayName: string | null;
  selected: boolean;
  writable: boolean;
  detailScope: boolean;
  syncStatus: string;        // ok | delayed | paused | broken | reauth_required
  lastPolledAt: string | null;
}

/**
 * A1/A5 calendar-source registration. The poller upserts a row on every successful poll (a
 * calendar synced ok at T); the FE reads them for the calendar filter + sync-health banner. The
 * A0 read-model does NOT depend on this (it reads calendar_event); this is informational. RLS-bound
 * via the GUC. ON CONFLICT preserves user/enrichment fields (selected, display_name, writable).
 */
export interface AgendaSourceRepository {
  registerCalendarSource(
    bindingId: string,
    input: { provider: string; providerCalendarId: string; detailScope?: boolean },
  ): Promise<void>;
  /** S3/S4/S5 — mark ONE calendar's sync health on a poll FAILURE (delayed/reauth_required); does
   *  NOT advance last_polled_at or touch detail_scope (it wasn't a successful poll). Upserts so a
   *  never-synced calendar that only ever failed still surfaces the banner. */
  markCalendarSourceStatus(bindingId: string, providerCalendarId: string, status: string): Promise<void>;
  /** S4 — credential/refresh failed for the whole binding: mark ALL its calendar sources (the
   *  binding is unusable until re-auth). No-op if the binding has no registered sources yet. */
  markBindingSourcesStatus(bindingId: string, status: string): Promise<void>;
  listCalendarSources(): Promise<CalendarSourceRow[]>;
}

/** A3 write side — native blocks (provider='native', workspace-local, no provider round-trip) +
 *  reschedule/cancel. Provider write-back (events.insert/patch/delete) rides the connector dispatch
 *  separately. All RLS-bound via the GUC. cancel is SOFT (tombstone, D9 — no agent hard-delete). */
export interface AgendaWriteRepository {
  createNativeBlock(input: {
    principalId: string | null;
    title: string;
    startsAt: string | null;
    endsAt: string | null;
    startsOn: string | null;
    allDay: boolean;
    busy: boolean;
  }): Promise<{ id: string }>;
  /** Reschedule a NATIVE event (provider events move via the dispatch path). Returns false if not found/owned. */
  rescheduleNative(eventId: string, startsAt: string | null, endsAt: string | null): Promise<boolean>;
  /** Soft-cancel (tombstone) an event so the read-model drops it. Returns false if not found/owned. */
  cancelEvent(eventId: string): Promise<boolean>;
}

/**
 * A3 provider write-back binding resolution. Picks the connector binding a provider calendar write
 * dispatches through: the acting principal's PERSONAL binding when present, else a workspace-shared
 * one. RLS-scoped (app.current_workspace GUC), so a cross-tenant binding is structurally invisible;
 * the dispatch's ConnectionResolver re-checks scope, so this is a convenience, never the authz.
 */
export interface AgendaBindingResolver {
  resolveProviderBinding(
    actingPrincipalId: string | null,
  ): Promise<{ bindingId: string; boundPrincipalId: string | null } | null>;
}
