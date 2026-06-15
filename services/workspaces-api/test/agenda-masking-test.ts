// Agenda A0 — free-busy masking gate (AGENDA-SURFACE.md §6, test:agenda-masking).
//
// The PRIVACY gate. Pure test of canViewEventDetail + the read-model's server-side masking
// projection (a fake repository injects calendar_event rows). Proves a personal-binding event
// is masked to an opaque "(busy)" block for a non-owner viewer, full for the owner / entitled,
// and ALWAYS masked for an autonomous agent (actingPrincipalId=null).
//
//   tsx test/agenda-masking-test.ts   (or: pnpm test:agenda-masking)

import { AgendaReadModel, type AgendaViewer } from '../src/modules/agenda/application/AgendaReadModel';
import { canViewEventDetail, parseAudience, MASKED_TITLE } from '../src/modules/agenda/domain/eventVisibility';
import type { AgendaRepository } from '../src/modules/agenda/domain/AgendaRepository';
import type { CalendarEventRow, EventAudience } from '../src/modules/agenda/domain/types';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

const WIN = { from: '2026-06-01T00:00:00.000Z', to: '2026-07-01T00:00:00.000Z' };
const scoped = (visibleTo: string[]): EventAudience => ({ mode: 'scoped', visibleTo });

function ev(over: Partial<CalendarEventRow>): CalendarEventRow {
  return {
    id: over.id ?? 'e1', provider: 'google_workspace', title: over.title ?? 'Dentist',
    startsAt: over.startsAt ?? '2026-06-10T11:00:00.000Z', endsAt: over.endsAt ?? '2026-06-10T12:00:00.000Z',
    startsOn: null, allDay: false, busy: true, status: 'confirmed',
    audience: over.audience ?? null, sourcePrincipalId: over.sourcePrincipalId ?? null,
    createdByPrincipalId: null, ...over,
  };
}
const repoWith = (events: CalendarEventRow[]): AgendaRepository => ({
  async calendarEventsInWindow() { return events; },
  async internalItemsInWindow() { return []; },
  async goalDeadlines() { return []; },
});
const firstEvent = async (events: CalendarEventRow[], viewer: AgendaViewer) =>
  (await new AgendaReadModel(repoWith(events)).timeline(WIN, viewer)).items[0];

(async () => {
  // ── pure predicate ───────────────────────────────────────────────────────────
  ok(canViewEventDetail('p1', { audience: null }) === true, 'public event (no audience) → visible to anyone');
  ok(canViewEventDetail('p1', { audience: scoped(['p1']) }) === true, 'scoped + viewer in visibleTo → visible');
  ok(canViewEventDetail('p1', { audience: scoped(['p2']), sourcePrincipalId: 'p1' }) === true, 'scoped + viewer is owner → visible (own calendar)');
  ok(canViewEventDetail('p3', { audience: scoped(['p2']), sourcePrincipalId: 'p1' }) === false, 'scoped + not entitled + not owner → hidden');
  ok(canViewEventDetail(null, { audience: scoped(['p2']) }) === false, 'scoped + no viewer (autonomous agent) → FAIL-CLOSED');

  // ── parseAudience hardening ────────────────────────────────────────────────────
  ok(parseAudience(null) === null, 'parseAudience(null) → null (public)');
  ok(parseAudience({ mode: 'public' }) === null, 'parseAudience(non-scoped) → null');
  ok(JSON.stringify(parseAudience({ mode: 'scoped', visibleTo: ['a', 1, ''] })) === JSON.stringify(scoped(['a'])), 'parseAudience drops non-string/empty entries');

  // ── end-to-end masking through the read-model ────────────────────────────────
  const personal = ev({ audience: scoped(['owner']), sourcePrincipalId: 'owner', title: 'Therapy', location: 'Clinic' });

  const ownerView = await firstEvent([personal], { principalId: 'owner', userId: 'u-owner' });
  ok(ownerView.title === 'Therapy' && ownerView.masked === false && ownerView.endsAt !== null, 'owner sees their personal event in FULL');

  const teammateView = await firstEvent([personal], { principalId: 'bob', userId: 'u-bob' });
  ok(teammateView.title === MASKED_TITLE && teammateView.masked === true && teammateView.endsAt === null,
    'teammate sees the personal event as an opaque (busy) block — no title, no end');

  const autonomousView = await firstEvent([personal], { principalId: null, userId: null });
  ok(autonomousView.title === MASKED_TITLE && autonomousView.masked === true,
    'autonomous agent (null principal) NEVER sees personal detail');

  const publicEv = ev({ audience: null, title: 'Team standup' });
  const anyView = await firstEvent([publicEv], { principalId: 'bob', userId: 'u-bob' });
  ok(anyView.title === 'Team standup' && anyView.masked === false, 'a workspace-shared (public) event is full for everyone');

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
