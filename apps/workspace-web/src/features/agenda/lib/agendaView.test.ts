// Agenda A2 — pure view-model unit test (vitest, FE CI). Logic also run-verified via tsx during build.
import { describe, it, expect } from 'vitest'
import { groupByDay, itemTime, kindMeta, weekRange, weekDays, hourRange, layoutDayTimed, isBandItem, gridDays, anchorFor, viewRange, periodLabel, monthGrid } from './agendaView'
import type { AgendaItem, AgendaItemKind } from '../api/types'

const mk = (id: string, kind: AgendaItemKind, startsAt: string, allDay = false, endsAt: string | null = null): AgendaItem => ({
  id, kind, title: id, startsAt, endsAt, allDay,
  source: { table: 't', refId: id, provider: null }, actorPrincipalId: null, status: null, href: '#', mutable: false, masked: false,
})

describe('agendaView', () => {
  it('groups a sorted stream into ascending per-day buckets', () => {
    const days = groupByDay([
      mk('a', 'event', '2026-06-10T09:00:00.000Z', false, '2026-06-10T10:00:00.000Z'),
      mk('b', 'deadline', '2026-06-10T00:00:00.000Z', true),
      mk('c', 'reminder', '2026-06-11T14:30:00.000Z'),
    ])
    expect(days.map((d) => d.dateKey)).toEqual(['2026-06-10', '2026-06-11'])
    expect(days[0].items.length).toBe(2)
  })

  it('labels item time (timed range vs all-day)', () => {
    expect(itemTime(mk('x', 'event', '2026-06-10T09:00:00.000Z', false, '2026-06-10T10:00:00.000Z'))).toBe('09:00–10:00')
    expect(itemTime(mk('y', 'deadline', '2026-06-10T00:00:00.000Z', true))).toBe('All day')
  })

  it('maps kind → tone', () => {
    expect(kindMeta('approval_due').tone).toBe('approval')
    expect(kindMeta('wake').tone).toBe('run')
  })

  it('weekRange is the Mon-start 7-day UTC window', () => {
    const wr = weekRange(new Date('2026-06-10T12:00:00.000Z')) // a Wednesday
    expect(wr.from).toBe('2026-06-08T00:00:00.000Z')
    expect(new Date(wr.to).getTime() - new Date(wr.from).getTime()).toBe(7 * 86_400_000)
  })

  it('weekDays yields 7 columns and flags today', () => {
    const cols = weekDays('2026-06-08T00:00:00.000Z', '2026-06-10')
    expect(cols.map((c) => c.dayNum)).toEqual([8, 9, 10, 11, 12, 13, 14])
    expect(cols.find((c) => c.isToday)?.dateKey).toBe('2026-06-10')
    expect(cols[0].weekday).toBeTruthy()
  })

  it('isBandItem: all-day OR a deadline marker', () => {
    expect(isBandItem(mk('a', 'deadline', '2026-06-10T15:00:00.000Z'))).toBe(true)
    expect(isBandItem(mk('b', 'event', '2026-06-10T00:00:00.000Z', true))).toBe(true)
    expect(isBandItem(mk('c', 'event', '2026-06-10T09:00:00.000Z', false, '2026-06-10T10:00:00.000Z'))).toBe(false)
  })

  it('hourRange defaults to 8..18 and expands to fit timed events', () => {
    expect(hourRange([])).toEqual({ start: 8, end: 18 })
    const r = hourRange([
      mk('early', 'event', '2026-06-10T06:30:00.000Z', false, '2026-06-10T07:00:00.000Z'),
      mk('late', 'event', '2026-06-10T19:00:00.000Z', false, '2026-06-10T20:30:00.000Z'),
      mk('band', 'deadline', '2026-06-10T23:00:00.000Z'), // ignored (band item)
    ])
    expect(r.start).toBe(6)
    expect(r.end).toBe(21)
  })

  it('layoutDayTimed packs overlapping events into side-by-side lanes', () => {
    const range = { start: 8, end: 18 }
    // a(9-11) overlaps b(10-12); c(13-14) is separate.
    const blocks = layoutDayTimed([
      mk('a', 'event', '2026-06-10T09:00:00.000Z', false, '2026-06-10T11:00:00.000Z'),
      mk('b', 'event', '2026-06-10T10:00:00.000Z', false, '2026-06-10T12:00:00.000Z'),
      mk('c', 'event', '2026-06-10T13:00:00.000Z', false, '2026-06-10T14:00:00.000Z'),
    ], range)
    const byId = Object.fromEntries(blocks.map((b) => [b.item.id, b]))
    expect(byId.a.colCount).toBe(2) // a + b share a cluster of width 2
    expect(byId.b.colCount).toBe(2)
    expect(byId.a.colIndex).not.toBe(byId.b.colIndex) // distinct lanes
    expect(byId.c.colCount).toBe(1) // c stands alone
    // a starts at 9 → (9-8)/10 = 10% from the top
    expect(Math.round(byId.a.topPct)).toBe(10)
    expect(byId.a.heightPct).toBeGreaterThan(0)
    // band items are excluded
    expect(layoutDayTimed([mk('d', 'deadline', '2026-06-10T15:00:00.000Z')], range)).toHaveLength(0)
  })

  // ── view modes (Day | Week | Month | Timeline) ──
  const REF = new Date('2026-06-10T12:00:00.000Z') // a Wednesday

  it('viewRange — day is a single UTC day', () => {
    const r = viewRange('day', REF)
    expect(r.from).toBe('2026-06-10T00:00:00.000Z')
    expect(r.to).toBe('2026-06-11T00:00:00.000Z')
  })

  it('viewRange — week is the Mon-start 7-day window', () => {
    const r = viewRange('week', REF)
    expect(r.from).toBe('2026-06-08T00:00:00.000Z') // Monday
    expect(r.to).toBe('2026-06-15T00:00:00.000Z')
  })

  it('viewRange — timeline is a 28-day window from the anchor day', () => {
    const r = viewRange('timeline', REF)
    expect(r.from).toBe('2026-06-10T00:00:00.000Z')
    expect(r.to).toBe('2026-07-08T00:00:00.000Z')
  })

  it('viewRange — month is the 42-day (6-week) Mon-start grid covering the month', () => {
    const r = viewRange('month', REF) // June 2026 — Jun 1 is a Monday
    expect(r.from).toBe('2026-06-01T00:00:00.000Z')
    expect(new Date(r.to).getTime() - new Date(r.from).getTime()).toBe(42 * 86_400_000)
  })

  it('anchorFor — shifts by the view unit (day=1d · week=7d · month=1mo · timeline=28d)', () => {
    expect(anchorFor('day', 1, REF).toISOString()).toBe('2026-06-11T00:00:00.000Z')
    expect(anchorFor('week', -1, REF).toISOString()).toBe('2026-06-03T00:00:00.000Z')
    expect(anchorFor('timeline', 1, REF).toISOString()).toBe('2026-07-08T00:00:00.000Z')
    expect(anchorFor('month', 1, REF).toISOString()).toBe('2026-07-10T00:00:00.000Z')
    expect(anchorFor('week', 0, REF).toISOString()).toBe('2026-06-10T00:00:00.000Z') // offset 0 = the day itself
  })

  it('gridDays — N columns from a start (day=1, week=7), today flagged', () => {
    expect(gridDays('2026-06-08T00:00:00.000Z', 1, '2026-06-08')[0].isToday).toBe(true)
    const wk = gridDays('2026-06-08T00:00:00.000Z', 7, '2026-06-10')
    expect(wk).toHaveLength(7)
    expect(wk[2].isToday).toBe(true) // Wed Jun 10
    expect(weekDays('2026-06-08T00:00:00.000Z', '2026-06-10')).toEqual(wk) // weekDays delegates to gridDays(,7,)
  })

  it('monthGrid — 42 cells, leading/trailing days flagged out-of-month', () => {
    const cells = monthGrid(REF, '2026-06-10') // June 2026 (Jun 1 = Mon → no leading spill)
    expect(cells).toHaveLength(42)
    expect(cells[0]).toMatchObject({ dateKey: '2026-06-01', inMonth: true })
    expect(cells.find((c) => c.dateKey === '2026-06-10')?.isToday).toBe(true)
    expect(cells.filter((c) => c.inMonth)).toHaveLength(30) // June has 30 days
    expect(cells[41].inMonth).toBe(false) // trailing July spill
  })

  it('periodLabel — view-appropriate (month name · day · range)', () => {
    expect(periodLabel('month', REF)).toMatch(/2026/)
    expect(periodLabel('day', REF)).toMatch(/Jun/)
    expect(periodLabel('week', REF)).toContain('–')
  })
})
