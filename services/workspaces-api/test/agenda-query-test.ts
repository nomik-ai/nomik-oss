// Agenda A0 — unified read-model gate (AGENDA-SURFACE.md §2.3, test:agenda-query).
//
// Pure test of AgendaReadModel.timeline with a fake repository: cross-source merge ordering
// (startsAt,id), the kinds filter, keyset pagination over the merged stream, and the
// goal-deadline charter parse + window filter (§G2).
//
//   tsx test/agenda-query-test.ts   (or: pnpm test:agenda-query)

import { AgendaReadModel } from '../src/modules/agenda/application/AgendaReadModel';
import type { AgendaRepository } from '../src/modules/agenda/domain/AgendaRepository';
import type { CalendarEventRow, InternalAgendaRow, GoalDeadlineRow } from '../src/modules/agenda/domain/types';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const WIN = { from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' };
const viewer = { principalId: 'p1', userId: 'u1' };

function evRow(id: string, startsAt: string): CalendarEventRow {
  return { id, provider: 'google_workspace', title: `event ${id}`, startsAt, endsAt: null, startsOn: null,
    allDay: false, busy: true, status: 'confirmed', audience: null, sourcePrincipalId: null, createdByPrincipalId: null };
}
function intRow(kind: InternalAgendaRow['kind'], refId: string, at: string): InternalAgendaRow {
  return { kind, refId, title: `${kind} ${refId}`, at };
}
const repo = (f: { events?: CalendarEventRow[]; internal?: InternalAgendaRow[]; goals?: GoalDeadlineRow[] }): AgendaRepository => ({
  async calendarEventsInWindow() { return f.events ?? []; },
  async internalItemsInWindow() { return f.internal ?? []; },
  async goalDeadlines() { return f.goals ?? []; },
});

(async () => {
  // ── cross-source merge ordering (startsAt asc) ───────────────────────────────
  const rm = new AgendaReadModel(repo({
    events: [evRow('a', '2026-06-10T09:00:00.000Z')],
    internal: [intRow('scheduled_run', 'w1', '2026-06-10T08:00:00.000Z'), intRow('approval_due', 'ap1', '2026-06-12T17:00:00.000Z')],
  }));
  const page = await rm.timeline(WIN, viewer);
  const times = page.items.map((i) => i.startsAt);
  ok(times.length === 3 && times[0] < times[1] && times[1] < times[2], 'sources merge-sort by startsAt across event + workflow + approval');
  ok(page.items[0].kind === 'scheduled_run' && page.items[1].kind === 'event', 'the 08:00 workflow precedes the 09:00 event');

  // ── kinds filter ─────────────────────────────────────────────────────────────
  const onlyEvents = await new AgendaReadModel(repo({
    events: [evRow('a', '2026-06-10T09:00:00.000Z')],
    internal: [intRow('reminder', 'n1', '2026-06-11T09:00:00.000Z')],
  })).timeline({ ...WIN, kinds: ['event'] }, viewer);
  ok(onlyEvents.items.length === 1 && onlyEvents.items[0].kind === 'event', 'kinds=[event] excludes the reminder');

  // ── keyset pagination over the merged stream ─────────────────────────────────
  const many = [1, 2, 3, 4, 5].map((n) => evRow(`e${n}`, `2026-06-1${n}T09:00:00.000Z`));
  const rmPage = new AgendaReadModel(repo({ events: many }));
  const p1 = await rmPage.timeline({ ...WIN, limit: 2 }, viewer);
  ok(p1.items.length === 2 && p1.nextCursor !== null, 'page 1 returns limit=2 + a nextCursor');
  const p2 = await rmPage.timeline({ ...WIN, limit: 2, cursor: p1.nextCursor }, viewer);
  ok(p2.items.length === 2 && p2.items[0].startsAt > p1.items[1].startsAt, 'page 2 continues strictly after page 1 (keyset)');
  const p3 = await rmPage.timeline({ ...WIN, limit: 2, cursor: p2.nextCursor }, viewer);
  ok(p3.items.length === 1 && p3.nextCursor === null, 'page 3 returns the last item + null cursor (no overlap, no gap)');
  const ids = [...p1.items, ...p2.items, ...p3.items].map((i) => i.id);
  ok(new Set(ids).size === 5, 'pagination covers all 5 items exactly once');

  // ── goal-deadline: charter parse + window filter (§G2) ────────────────────────
  const goals: GoalDeadlineRow[] = [
    { goalId: 'g-in', title: 'Ship Q3', deadlineRaw: '2026-06-20T17:00:00.000Z' },   // in window
    { goalId: 'g-out', title: 'Old goal', deadlineRaw: '2026-01-01T00:00:00.000Z' }, // before window → dropped
    { goalId: 'g-bad', title: 'Bad', deadlineRaw: 'not-a-date' },                     // invalid → dropped
  ];
  const gpage = await new AgendaReadModel(repo({ goals })).timeline(WIN, viewer);
  ok(gpage.items.length === 1 && gpage.items[0].id === 'deadline:g-in' && gpage.items[0].allDay === true,
    'only the in-window, valid goal deadline surfaces (out-of-window + malformed dropped)');

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
