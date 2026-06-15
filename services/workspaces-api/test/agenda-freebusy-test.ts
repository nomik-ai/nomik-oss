// Agenda A5 — free/busy gate (AGENDA-SURFACE.md §3 agenda_find_free). Pure test of findFreeSlots:
// interval subtraction over busy events, gaps < duration excluded, busy merge, daily working hours,
// and the degenerate guards. Mirror-based (no live provider). tsx test/agenda-freebusy-test.ts.
import { findFreeSlots } from '../src/modules/agenda/domain/freeBusy'

let pass = 0, fail = 0
const ok = (c: boolean, m: string, x?: string) => { if (c) { pass++; console.log('  ✓ ' + m) } else { fail++; console.log('  ✗ ' + m + (x ? '  — ' + x : '')) } }
const WIN = { from: '2026-06-10T08:00:00.000Z', to: '2026-06-10T18:00:00.000Z' }
const b = (s: string, e: string) => ({ startsAt: `2026-06-10T${s}:00.000Z`, endsAt: `2026-06-10T${e}:00.000Z` })

;(async () => {
  // empty window → one free slot = the whole window
  let s = findFreeSlots({ ...WIN, durationMins: 60, busy: [] })
  ok(s.length === 1 && s[0].startsAt === WIN.from && s[0].endsAt === WIN.to, 'no busy → the whole window is one free slot')

  // two meetings → three gaps (each ≥ 60m)
  s = findFreeSlots({ ...WIN, durationMins: 60, busy: [b('10:00', '11:00'), b('14:00', '15:00')] })
  ok(s.length === 3, 'two busy blocks → three free gaps', JSON.stringify(s.map((x) => x.startsAt + '→' + x.endsAt)))
  ok(s[0].endsAt === '2026-06-10T10:00:00.000Z' && s[1].startsAt === '2026-06-10T11:00:00.000Z' && s[2].startsAt === '2026-06-10T15:00:00.000Z',
    'gaps land exactly between the busy blocks')

  // a sub-duration gap is excluded
  s = findFreeSlots({ ...WIN, durationMins: 60, busy: [b('08:00', '17:30')] })
  ok(s.length === 0, 'the only gap (30m) is shorter than the 60m duration → no slot')

  // overlapping busy merged
  s = findFreeSlots({ ...WIN, durationMins: 60, busy: [b('10:00', '12:00'), b('11:00', '13:00')] })
  ok(s.length === 2 && s[0].endsAt === '2026-06-10T10:00:00.000Z' && s[1].startsAt === '2026-06-10T13:00:00.000Z', 'overlapping busy blocks merge → two gaps')

  // daily working hours clamp (09:00–12:00 UTC), no busy → one slot within hours
  s = findFreeSlots({ ...WIN, durationMins: 60, busy: [], withinHours: { startMin: 9 * 60, endMin: 12 * 60 } })
  ok(s.length === 1 && s[0].startsAt === '2026-06-10T09:00:00.000Z' && s[0].endsAt === '2026-06-10T12:00:00.000Z', 'withinHours clamps free slots to the daily working window')

  // duration longer than any gap → none
  ok(findFreeSlots({ ...WIN, durationMins: 600, busy: [b('12:00', '12:30')] }).length === 0, 'duration longer than every gap → no slot')

  // degenerate guards
  ok(findFreeSlots({ from: WIN.to, to: WIN.from, durationMins: 60, busy: [] }).length === 0, 'from ≥ to → []')
  ok(findFreeSlots({ ...WIN, durationMins: 0, busy: [] }).length === 0, 'duration 0 → []')

  console.log(`\n${fail ? '✗ FAIL' : '✓ PASS'} — ${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
})()
