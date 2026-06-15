// 🟢 DOMAIN LAYER — Agenda surface A0 (AGENDA-SURFACE.md §2.3).
//
// The Agenda is the workspace "time plane": one scope-aware read-model that UNIONs every
// time-anchored entity into a common `AgendaItem`. A0 ships these sources (the goal-deadline
// source reads `goal.charter.deadline` defensively — no migration, surfaces nothing until a
// deadline is set on a charter; §G2):
//   event           ← workspace.calendar_event   (the owned mirror)
//   scheduled_run   ← workspace.workflow.next_run_at         (trigger_kind='schedule', not archived)
//   wake            ← workspace.workflow_run.wake_at         (status='waiting')
//   approval_due    ← workspace.action_approval.expires_at   (status='pending')
//   reminder        ← workspace.notification.snoozed_until   (status='snoozed', the viewer's rows)
//   deadline        ← the goal RECORD's charter->>'deadline' (workspace.record, object_type='goal'; app-parsed; defensive)
// (digest = a synthesized 08:00/day marker, handled in the read-model — not a DB source.)

export type AgendaItemKind =
  | 'event' | 'scheduled_run' | 'wake' | 'approval_due' | 'reminder' | 'deadline' | 'digest';

/** The free-busy masking seam (§6) — mirrors MessageAudience. NULL audience = public-in-space. */
export interface EventAudience {
  readonly mode: 'scoped';
  readonly visibleTo: readonly string[];
}

/** An agent's PROPOSED change to an event, held for human approval (§2.1/§3 intent-preview). Surfaced
 *  only while its approval is still pending — resolved/denied/expired ⇒ auto-hidden. The FE renders a
 *  🤖-pending chip from it; the underlying event keeps showing its current (synced) state until the
 *  gate clears and the provider applies the change. */
export interface AgendaProposal {
  readonly kind: 'reschedule' | 'cancel';
  readonly startsAt?: string | null;   // proposed new start (reschedule)
  readonly endsAt?: string | null;
  readonly approvalId: string;         // the pending action_approval gating it
}

/** One item on the unified timeline. `masked` events carry only {busy,start,end} — title is '(busy)'. */
export interface AgendaItem {
  readonly id: string;                 // `${kind}:${refId}` — stable, dedup-friendly
  readonly kind: AgendaItemKind;
  readonly title: string;
  readonly startsAt: string;           // ISO 8601 (all-day → midnight of starts_on in UTC)
  readonly endsAt: string | null;
  readonly allDay: boolean;
  readonly source: { readonly table: string; readonly refId: string; readonly provider: string | null };
  readonly icalUid?: string | null; // RFC 5545 UID — the cross-space/cross-domain dedup key (A4); null for non-events
  readonly actorPrincipalId: string | null;
  readonly status: string | null;
  readonly href: string;               // deep-link into the owning surface
  readonly mutable: boolean;           // can the Agenda reschedule/cancel it? (events yes; a digest no)
  readonly masked: boolean;            // free-busy masked (personal event, viewer not entitled)
  readonly proposed?: AgendaProposal | null; // a held agent proposal (intent-preview overlay); entitled viewers only
}

export interface AgendaQuery {
  readonly from: string;               // ISO window start (inclusive)
  readonly to: string;                 // ISO window end (exclusive)
  readonly kinds?: readonly AgendaItemKind[];
  readonly limit?: number;             // default 200, max 500
  readonly cursor?: string | null;     // keyset over the merged (startsAt,id) stream
}

export interface AgendaPage {
  readonly items: readonly AgendaItem[];
  readonly nextCursor: string | null;
}

// ── repository row shapes (what the SQL returns; the read-model maps these → AgendaItem) ──

/** A calendar_event mirror row — the subset the read-model + masking need. */
export interface CalendarEventRow {
  readonly id: string;
  readonly provider: string;
  readonly icalUid?: string | null;
  readonly title: string | null;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly startsOn: string | null;
  readonly allDay: boolean;
  readonly busy: boolean;
  readonly status: string | null;
  readonly audience: EventAudience | null;
  readonly sourcePrincipalId: string | null;
  readonly createdByPrincipalId: string | null;
  readonly localOverlay?: AgendaProposal | null; // a held agent proposal stored on the row (§2.1)
}

/** The FULL calendar_event detail (the A3 detail panel / spec §13 right rail) — the columns the lean
 *  timeline list omits: attendees+RSVP, etag, sync_state, location, organizer, tz. */
export interface CalendarEventDetailRow extends CalendarEventRow {
  readonly providerCalendarId: string | null;  // the calendar to target on write-back (null for native blocks)
  readonly etag: string | null;
  readonly syncState: string;
  readonly location: string | null;
  readonly organizerEmail: string | null;
  readonly tz: string | null;
  readonly responseStatus: string | null;     // the owner's RSVP (self attendee)
  readonly attendees: ReadonlyArray<{ email: string | null; name: string | null; response: string | null }>;
}

/** The masked-or-full event detail the GET /agenda/events/:id endpoint returns (§13 detail panel).
 *  A non-entitled viewer gets ONLY {busy,start,end,masked} — never title/attendees/location (§6). */
export interface AgendaEventDetail {
  readonly id: string;
  readonly provider: string;
  readonly providerCalendarId: string | null;  // null for native blocks / when masked; the write-back target calendar
  readonly title: string;                      // '(busy)' when masked
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly startsOn: string | null;
  readonly allDay: boolean;
  readonly busy: boolean;
  readonly status: string | null;
  readonly syncState: string;
  readonly etag: string | null;
  readonly location: string | null;            // null when masked
  readonly organizerEmail: string | null;      // null when masked
  readonly tz: string | null;
  readonly responseStatus: string | null;
  readonly icalUid: string | null;
  readonly attendees: ReadonlyArray<{ email: string | null; name: string | null; response: string | null }>; // [] when masked
  readonly masked: boolean;
  readonly proposed: AgendaProposal | null;     // a held agent proposal (entitled viewers only)
}

/** A row from the 4-source internal UNION (workflow / workflow_run / approval / notification). */
export interface InternalAgendaRow {
  readonly kind: Extract<AgendaItemKind, 'scheduled_run' | 'wake' | 'approval_due' | 'reminder'>;
  readonly refId: string;
  readonly title: string | null;
  readonly at: string;                 // ISO — the time anchor
}

/** A goal whose charter carries a deadline (the raw value is validated/parsed in the read-model). */
export interface GoalDeadlineRow {
  readonly goalId: string;
  readonly title: string;
  readonly deadlineRaw: string;        // charter->>'deadline' (text; may be invalid → dropped)
}

export const AGENDA_LIMIT_DEFAULT = 200;
export const AGENDA_LIMIT_MAX = 500;

// ── A1 sync: the mirror-write shape produced by the provider event mapper ──
// `audience` is stamped here from the binding scope (the free-busy masking seam, §6):
// a principal-bound (personal) binding → {mode:'scoped',visibleTo:[owner]}; a workspace
// binding → null (public-in-space). `syncState='deleted_remote'` tombstones a cancelled event.
export interface CalendarEventUpsert {
  readonly providerCalendarId: string;
  readonly providerEventId: string;
  readonly icalUid: string | null;
  readonly etag: string | null;
  readonly title: string | null;
  readonly startsAt: string | null;   // ISO — timed events
  readonly endsAt: string | null;
  readonly startsOn: string | null;   // YYYY-MM-DD — all-day events
  readonly allDay: boolean;
  readonly tz: string | null;
  readonly location: string | null;
  readonly status: string | null;     // confirmed | tentative | cancelled
  readonly responseStatus: string | null; // the owner's RSVP (self attendee)
  readonly busy: boolean;
  readonly organizerEmail: string | null;
  readonly attendees: ReadonlyArray<{ email: string | null; name: string | null; response: string | null }>;
  readonly recurrence: { rrule?: readonly string[]; masterEventId?: string } | null;
  readonly isRecurringMaster: boolean;
  readonly audience: EventAudience | null;
  readonly sourcePrincipalId: string | null;
  readonly syncState: 'synced' | 'deleted_remote';
}
