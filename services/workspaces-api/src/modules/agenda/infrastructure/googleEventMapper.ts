// 🟡 INFRASTRUCTURE — Agenda A1: pure Google Calendar event → mirror-row mapper.
//
// Maps a Google Calendar `events.list` item (singleEvents:true, showDeleted:true) into a
// CalendarEventUpsert. PURE + deterministic (no I/O) so the whole sync mapping is unit-tested
// without a live Google. The audience stamp here IS the free-busy masking seam (§6): a
// principal-bound (personal) binding → scoped to its owner; a workspace binding → public.

import type { CalendarEventUpsert, EventAudience } from '../domain/types';

interface GEventDate { date?: string; dateTime?: string; timeZone?: string }
interface GAttendee { email?: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean }
export interface GoogleEvent {
  id?: string;
  status?: string;                 // confirmed | tentative | cancelled
  summary?: string;
  location?: string;
  iCalUID?: string;
  etag?: string;
  htmlLink?: string;
  transparency?: string;           // 'transparent' = free
  start?: GEventDate;
  end?: GEventDate;
  organizer?: { email?: string; self?: boolean };
  attendees?: GAttendee[];
  recurrence?: string[];           // RRULE/EXDATE strings — present on a master
  recurringEventId?: string;       // present on an instance/exception
}

export interface MapCtx {
  readonly calendarId: string;
  readonly boundPrincipalId: string | null; // the binding's principal (personal) or null (workspace-shared)
}

const isoOrNull = (v?: string): string | null => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};

/** Map one Google event → a mirror upsert. Returns null if it has no id (can't key the row). */
export function mapGoogleEvent(e: GoogleEvent, ctx: MapCtx): CalendarEventUpsert | null {
  if (!e.id) return null;

  const cancelled = e.status === 'cancelled';
  const allDay = !!e.start?.date && !e.start?.dateTime;

  const attendees = (e.attendees ?? []).map((a) => ({
    email: a.email ?? null,
    name: a.displayName ?? null,
    response: a.responseStatus ?? null,
  }));
  // The owner's RSVP = the `self` attendee's responseStatus (Google flags the connected
  // account with self:true). Falls back to null when the account isn't in the attendee list.
  const responseStatus = (e.attendees ?? []).find((a) => a.self)?.responseStatus ?? null;

  const recurrence = e.recurrence?.length
    ? { rrule: e.recurrence }
    : e.recurringEventId
      ? { masterEventId: e.recurringEventId }
      : null;

  // THE masking stamp: a personal-binding event is scoped to its owner; a workspace binding is public.
  const audience: EventAudience | null = ctx.boundPrincipalId
    ? { mode: 'scoped', visibleTo: [ctx.boundPrincipalId] }
    : null;

  return {
    providerCalendarId: ctx.calendarId,
    providerEventId: e.id,
    icalUid: e.iCalUID ?? null,
    etag: e.etag ?? null,
    title: e.summary ?? null,
    startsAt: allDay ? null : isoOrNull(e.start?.dateTime),
    endsAt: allDay ? null : isoOrNull(e.end?.dateTime),
    startsOn: allDay ? (e.start?.date ?? null) : null,
    allDay,
    tz: e.start?.timeZone ?? null,
    location: e.location ?? null,
    status: e.status ?? null,
    responseStatus,
    busy: e.transparency !== 'transparent', // transparent = free; default busy
    organizerEmail: e.organizer?.email ?? null,
    attendees,
    recurrence,
    isRecurringMaster: !!e.recurrence?.length,
    audience,
    sourcePrincipalId: ctx.boundPrincipalId,
    syncState: cancelled ? 'deleted_remote' : 'synced',
  };
}
