// 🟡 INFRASTRUCTURE — Agenda A3: pure agenda-spec → Google Calendar request-body mappers.
//
// The inverse of googleEventMapper (Google → row): turns a ProviderEventSpec into the
// `requestBody` a `calendar_api` events.insert/patch passthrough expects. PURE + deterministic
// (no I/O, no Date.now — windows are derived from the caller's ISO inputs) so write mapping is
// unit-tested without a live Google.

import type { ProviderEventSpec } from '../domain/AgendaProviderWriter';

/** YYYY-MM-DD + n days (UTC). Google all-day `end.date` is EXCLUSIVE, so a one-day event ends
 *  on the next day. Returns null if the day can't be parsed. */
export function addDays(day: string | null, n: number): string | null {
  if (!day) return null;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t)) return null;
  return new Date(t + n * 86_400_000).toISOString().slice(0, 10);
}

/** ISO + 1h — the default end for a timed event with no explicit end. Null-safe. */
export function plusHour(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t + 3_600_000).toISOString();
}

/** ProviderEventSpec → a Google Calendar `events.insert` requestBody. */
export function toGoogleEventResource(spec: ProviderEventSpec): Record<string, unknown> {
  const body: Record<string, unknown> = { summary: spec.title };
  if (spec.location) body.location = spec.location;
  if (spec.description) body.description = spec.description;
  if (spec.allDay) {
    const day = spec.startsOn ?? (spec.startsAt ? spec.startsAt.slice(0, 10) : null);
    body.start = { date: day };
    body.end = { date: addDays(day, 1) }; // exclusive end
  } else {
    body.start = { dateTime: spec.startsAt };
    body.end = { dateTime: spec.endsAt ?? plusHour(spec.startsAt) };
  }
  if (spec.attendees.length) body.attendees = spec.attendees.map((email) => ({ email }));
  // transparency:'transparent' = "free" (doesn't block free/busy); default (omitted) = "busy".
  if (!spec.busy) body.transparency = 'transparent';
  return body;
}

/** A timed reschedule patch body (events.patch start/end). */
export function toGooglePatchBody(startsAt: string, endsAt: string | null): Record<string, unknown> {
  return { start: { dateTime: startsAt }, end: { dateTime: endsAt ?? plusHour(startsAt) } };
}
