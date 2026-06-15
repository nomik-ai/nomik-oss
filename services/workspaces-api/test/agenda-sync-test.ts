// Agenda A1 — provider-event sync mapping gate (AGENDA-SURFACE.md §7.2, test:agenda-sync).
//
// Pure test of mapGoogleEvent: timed vs all-day, attendees + the owner's RSVP, recurrence
// master vs instance, cancelled → tombstone, free/busy, and — the privacy wire — the audience
// stamp from the binding scope (personal binding → scoped; workspace binding → public).
// Deterministic: no live Google, no DB (the upsert SQL is exercised by the RLS canary + tsc).
//
//   tsx test/agenda-sync-test.ts   (or: pnpm test:agenda-sync)

import { mapGoogleEvent, type GoogleEvent } from '../src/modules/agenda/infrastructure/googleEventMapper';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const PERSONAL = { calendarId: 'primary', boundPrincipalId: 'owner-p1' };
const WORKSPACE = { calendarId: 'primary', boundPrincipalId: null };

(async () => {
  // ── timed event + attendees + owner RSVP + organizer + busy default ──────────
  const timed: GoogleEvent = {
    id: 'ev-timed', status: 'confirmed', summary: 'Client call', location: 'Zoom',
    iCalUID: 'abc@google.com', etag: '"123"',
    start: { dateTime: '2026-06-10T14:00:00Z', timeZone: 'Europe/Paris' },
    end: { dateTime: '2026-06-10T15:00:00Z' },
    organizer: { email: 'me@acme.com' },
    attendees: [{ email: 'me@acme.com', responseStatus: 'accepted', self: true }, { email: 'client@x.com', displayName: 'Client', responseStatus: 'needsAction' }],
  };
  const t = mapGoogleEvent(timed, WORKSPACE)!;
  ok(t.allDay === false && t.startsAt === '2026-06-10T14:00:00.000Z' && t.startsOn === null, 'timed event → startsAt ISO, allDay false, startsOn null');
  ok(t.tz === 'Europe/Paris' && t.icalUid === 'abc@google.com' && t.etag === '"123"', 'tz + iCalUID + etag carried');
  ok(t.attendees.length === 2 && t.responseStatus === 'accepted', 'attendees mapped + owner RSVP = the self attendee (accepted)');
  ok(t.organizerEmail === 'me@acme.com' && t.busy === true, 'organizer carried + busy defaults true');
  ok(t.syncState === 'synced' && t.status === 'confirmed', 'confirmed → synced');

  // ── all-day event ────────────────────────────────────────────────────────────
  const allday: GoogleEvent = { id: 'ev-ad', status: 'confirmed', summary: 'Holiday', start: { date: '2026-06-12' }, end: { date: '2026-06-13' } };
  const ad = mapGoogleEvent(allday, WORKSPACE)!;
  ok(ad.allDay === true && ad.startsOn === '2026-06-12' && ad.startsAt === null, 'all-day event → startsOn date, allDay true, startsAt null');

  // ── cancelled → tombstone ─────────────────────────────────────────────────────
  const cancelled = mapGoogleEvent({ id: 'ev-x', status: 'cancelled', start: { dateTime: '2026-06-10T09:00:00Z' } }, WORKSPACE)!;
  ok(cancelled.syncState === 'deleted_remote' && cancelled.status === 'cancelled', 'cancelled event → deleted_remote tombstone');

  // ── recurrence: master vs instance ────────────────────────────────────────────
  const master = mapGoogleEvent({ id: 'ev-m', status: 'confirmed', recurrence: ['RRULE:FREQ=WEEKLY'], start: { dateTime: '2026-06-10T10:00:00Z' } }, WORKSPACE)!;
  ok(master.isRecurringMaster === true && master.recurrence?.rrule?.[0] === 'RRULE:FREQ=WEEKLY', 'recurrence master → isRecurringMaster + rrule');
  const instance = mapGoogleEvent({ id: 'ev-i', status: 'confirmed', recurringEventId: 'ev-m', start: { dateTime: '2026-06-17T10:00:00Z' } }, WORKSPACE)!;
  ok(instance.isRecurringMaster === false && instance.recurrence?.masterEventId === 'ev-m', 'recurrence instance → masterEventId, not a master');

  // ── free/busy ──────────────────────────────────────────────────────────────────
  const free = mapGoogleEvent({ id: 'ev-f', status: 'confirmed', transparency: 'transparent', start: { dateTime: '2026-06-10T10:00:00Z' } }, WORKSPACE)!;
  ok(free.busy === false, 'transparency=transparent → busy false (free)');

  // ── THE masking stamp (audience from binding scope) ──────────────────────────
  const personalEv = mapGoogleEvent(timed, PERSONAL)!;
  ok(personalEv.audience?.mode === 'scoped' && personalEv.audience.visibleTo[0] === 'owner-p1' && personalEv.sourcePrincipalId === 'owner-p1',
    'PERSONAL binding → audience scoped to the owner (free-busy masking wired at sync)');
  ok(t.audience === null && t.sourcePrincipalId === null, 'WORKSPACE binding → audience null (public-in-space)');

  // ── no id → skipped ──────────────────────────────────────────────────────────
  ok(mapGoogleEvent({ status: 'confirmed' }, WORKSPACE) === null, 'event with no id → null (cannot key the row)');

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
