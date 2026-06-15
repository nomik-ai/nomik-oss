// Agenda A3 — pure form/time helpers for the create + reschedule surfaces. No React, no DOM:
// the <input type="datetime-local"> value is a tz-naive local string (YYYY-MM-DDTHH:mm); these
// convert it to/from the ISO-8601 the API speaks, validate, and assemble the write payloads.
// Kept pure so the view stays toolchain-light and the conversions are unit-tested (eventForm.test.ts).
import type { CreateEventInput, RescheduleInput } from '../api/types'

// Sentinel for the "Workspace time block" (native, no provider) option in the calendar picker.
// SimpleSelect/Radix forbid an empty-string item value, so a non-empty sentinel stands in for "no calendar".
export const NATIVE_CALENDAR = '__native__'

const pad2 = (n: number) => String(n).padStart(2, '0')

/** Does this calendar selection mean "a native workspace block" (no provider write-back)? */
export const isNativeCalendar = (calendar: string): boolean => !calendar.trim() || calendar === NATIVE_CALENDAR

/** A tz-naive local datetime string (YYYY-MM-DDTHH:mm) → an absolute ISO instant (UTC). null if blank/invalid. */
export function localInputToIso(local: string): string | null {
  if (!local) return null
  const t = Date.parse(local) // no offset → parsed in the runtime's local tz, exactly what the picker meant
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** An ISO instant → the local YYYY-MM-DDTHH:mm a <input type="datetime-local"> expects. '' if blank. */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** The YYYY-MM-DD a <input type="date"> expects — from an all-day event's startsOn (preferred) or an ISO. */
export function isoToDateInput(startsOn: string | null | undefined, iso?: string | null): string {
  if (startsOn) return startsOn
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Sensible defaults for a new timed event: the next top-of-the-hour, one hour long. */
export function defaultTimes(now: Date): { start: string; end: string } {
  const start = new Date(now)
  start.setMinutes(0, 0, 0)
  start.setHours(start.getHours() + 1)
  const end = new Date(start)
  end.setHours(end.getHours() + 1)
  return { start: isoToLocalInput(start.toISOString()), end: isoToLocalInput(end.toISOString()) }
}

export interface EventFormState {
  title: string
  allDay: boolean
  start: string // datetime-local (timed) OR date (all-day)
  end: string   // datetime-local (timed); '' = open-ended
  location: string
  description: string
  calendar: string // '' = native workspace block; else a provider_calendar_id
  attendees: string // free text — comma / space / newline separated emails
}

export function emptyEventForm(now: Date, calendar = NATIVE_CALENDAR): EventFormState {
  const { start, end } = defaultTimes(now)
  return { title: '', allDay: false, start, end, location: '', description: '', calendar, attendees: '' }
}

/** Split free-text attendees into de-duped, well-formed emails. */
export function parseAttendees(raw: string): string[] {
  const seen = new Set<string>()
  for (const tok of raw.split(/[\s,;]+/)) {
    const e = tok.trim().toLowerCase()
    if (e.includes('@') && e.length > 2) seen.add(e)
  }
  return [...seen]
}

/** null = valid. Otherwise a human message for the form's error line. */
export function validateEventForm(f: EventFormState): string | null {
  if (!f.title.trim()) return 'A title is required.'
  if (!f.start) return f.allDay ? 'Pick a date.' : 'Pick a start time.'
  if (!f.allDay) {
    const s = localInputToIso(f.start)
    if (!s) return 'The start time is invalid.'
    if (f.end) {
      const e = localInputToIso(f.end)
      if (!e) return 'The end time is invalid.'
      if (e <= s) return 'The end time must be after the start time.'
    }
  }
  return null
}

/** Assemble the POST /agenda/events body from a validated form. Omits `calendar` for a native block;
 *  attendees only ride along for a real provider event (they trigger the outbound invite). */
export function buildCreatePayload(f: EventFormState): CreateEventInput {
  const calendar = isNativeCalendar(f.calendar) ? undefined : f.calendar.trim()
  const location = f.location.trim() || undefined
  const description = f.description.trim() || undefined
  const attendees = calendar ? parseAttendees(f.attendees) : []
  if (f.allDay) {
    return {
      title: f.title.trim(), allDay: true, startsOn: f.start, location, description, calendar,
      ...(attendees.length ? { attendees } : {}),
    }
  }
  return {
    title: f.title.trim(), allDay: false,
    startsAt: localInputToIso(f.start), endsAt: f.end ? localInputToIso(f.end) : null,
    location, description, calendar, ...(attendees.length ? { attendees } : {}),
  }
}

/** Assemble the PATCH /agenda/events/:id body (a move). Timed-only — the native reschedule path
 *  writes starts_at/ends_at; all-day moves are deferred (the form is hidden for them). */
export function buildReschedulePayload(start: string, end: string, calendar: string | null): RescheduleInput {
  return {
    startsAt: localInputToIso(start) ?? start,
    endsAt: end ? localInputToIso(end) : null,
    ...(calendar ? { calendar } : {}),
  }
}
