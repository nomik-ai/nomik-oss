// Agenda A4 — account cross-space merge gate (AGENDA-SURFACE.md §5.4). Pure test of
// mergeAccountItems: dedup by ical_uid (a synced event mirrored into >1 space → once; the
// entitled/unmasked copy wins), keep no-ical_uid items (space-unique), sort, keyset. The fan-out
// (per-space runInWorkspace) is IO integration tsc-verified; the per-space read-model is PG-tested
// (agenda-dod); this proves the cross-space merge algorithm.
//
//   tsx test/agenda-account-test.ts   (or: pnpm test:agenda-account)
import { mergeAccountItems } from '../src/modules/agenda/application/AccountAgendaReadModel'
import type { AgendaItem, AgendaQuery } from '../src/modules/agenda/domain/types'

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }

const item = (over: Partial<AgendaItem>): AgendaItem => ({
  id: 'x', kind: 'event', title: 't', startsAt: '2026-06-10T09:00:00.000Z', endsAt: null, allDay: false,
  source: { table: 'calendar_event', refId: 'r', provider: 'google_workspace' }, icalUid: null,
  actorPrincipalId: null, status: null, href: '#', mutable: true, masked: false, ...over,
})

// Two spaces. A shared synced event (same ical_uid) appears in BOTH: FULL in space A (the owner's),
// MASKED in space B. Plus a unique event per space + a no-ical_uid reminder.
const all: AgendaItem[] = [
  item({ id: 'event:a1', startsAt: '2026-06-10T11:00:00.000Z', icalUid: 'shared@x', title: 'Dentist', masked: false }),
  item({ id: 'event:b1', startsAt: '2026-06-10T11:00:00.000Z', icalUid: 'shared@x', title: '(busy)', masked: true }),
  item({ id: 'event:a2', startsAt: '2026-06-10T09:00:00.000Z', icalUid: 'a-only@x', title: 'A standup' }),
  item({ id: 'event:b2', startsAt: '2026-06-12T14:00:00.000Z', icalUid: 'b-only@x', title: 'B review' }),
  item({ id: 'reminder:n1', kind: 'reminder', startsAt: '2026-06-11T08:00:00.000Z', icalUid: null, title: 'Snoozed' }),
]
const q: AgendaQuery = { from: '2026-06-08T00:00:00.000Z', to: '2026-06-15T00:00:00.000Z' }

;(async () => {
  const page = mergeAccountItems(all, 2, false, q)
  ok(page.spaces === 2 && page.truncatedSpaces === false, 'spaces count + truncation flag passed through')
  const shared = page.items.filter((i) => i.icalUid === 'shared@x')
  ok(shared.length === 1, 'a synced event mirrored into 2 spaces is deduped to ONE')
  ok(shared[0].masked === false && shared[0].title === 'Dentist', 'the entitled (unmasked) copy wins the dedup')
  ok(page.items.length === 4, 'merged = shared(1) + a-only + b-only + reminder = 4 (was 5 across spaces)', String(page.items.length))
  const times = page.items.map((i) => i.startsAt)
  ok(times[0] <= times[1] && times[1] <= times[2] && times[2] <= times[3], 'merged stream sorted by startsAt across spaces')
  ok(page.items.some((i) => i.title === 'Snoozed'), 'a no-ical_uid item (reminder) is kept — space-unique, never deduped')

  // dedup is order-independent: masked-first then unmasked → unmasked still wins
  const rev = mergeAccountItems([all[1], all[0]], 2, false, q)
  ok(rev.items.length === 1 && rev.items[0].masked === false, 'dedup prefers unmasked regardless of arrival order')

  // keyset over the merged stream
  const p1 = mergeAccountItems(all, 2, false, { ...q, limit: 2 })
  ok(p1.items.length === 2 && p1.nextCursor !== null, 'keyset page 1: limit 2 + nextCursor')
  const p2 = mergeAccountItems(all, 2, false, { ...q, limit: 2, cursor: p1.nextCursor })
  ok(p2.items.length >= 1 && p2.items[0].startsAt >= p1.items[1].startsAt, 'keyset page 2 continues strictly after page 1')

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
