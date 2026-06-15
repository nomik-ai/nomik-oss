// Agenda surface (A2) — pure view-model. Buckets the read-model's sorted AgendaItem[] into
// per-day groups and supplies render metadata (kind label/tone, time label). PURE (no React,
// no I/O) so the layout logic is unit-tested without a browser. The JSX renderer is a thin
// consumer. Tones map to T5 semantic tokens in the component (never raw hex).

import type { AgendaItem, AgendaItemKind } from '../api/types'

export type KindTone = 'event' | 'run' | 'approval' | 'reminder' | 'deadline'

const KIND_META: Record<AgendaItemKind, { label: string; tone: KindTone }> = {
  event: { label: 'Event', tone: 'event' },
  scheduled_run: { label: 'Scheduled run', tone: 'run' },
  wake: { label: 'Resumes', tone: 'run' },
  approval_due: { label: 'Approval due', tone: 'approval' },
  reminder: { label: 'Reminder', tone: 'reminder' },
  deadline: { label: 'Deadline', tone: 'deadline' },
  digest: { label: 'Digest', tone: 'reminder' },
}

export function kindMeta(kind: AgendaItemKind): { label: string; tone: KindTone } {
  return KIND_META[kind] ?? { label: kind, tone: 'event' }
}

export interface AgendaDay {
  dateKey: string // YYYY-MM-DD (UTC bucket)
  label: string // e.g. "Wed, Jun 10"
  items: AgendaItem[]
}

const dayKey = (iso: string): string => iso.slice(0, 10)

// The agenda grid is a UTC calendar plane (every cell is a UTC day), so the timezone stays pinned
// to UTC by design — only the LOCALE shapes the label order/separators. `locale` is optional and
// defaults to the runtime locale (the prior behavior); the React layer passes the viewer's locale.
function dayLabel(dateKey: string, locale?: string): string {
  const d = new Date(`${dateKey}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime())) return dateKey
  return d.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

/** Group a (pre-sorted-by-startsAt) AgendaItem[] into ascending per-day buckets. */
export function groupByDay(items: AgendaItem[], locale?: string): AgendaDay[] {
  const map = new Map<string, AgendaItem[]>()
  for (const it of items) {
    const k = dayKey(it.startsAt)
    const arr = map.get(k)
    if (arr) arr.push(it)
    else map.set(k, [it])
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dateKey, dayItems]) => ({ dateKey, label: dayLabel(dateKey, locale), items: dayItems }))
}

/** Render label for an item's time: "All day" for all-day, else "HH:MM" (UTC) with an optional end. */
export function itemTime(it: AgendaItem, locale?: string): string {
  if (it.allDay) return 'All day'
  const start = hhmm(it.startsAt, locale)
  if (!start) return ''
  const end = it.endsAt ? hhmm(it.endsAt, locale) : null
  return end ? `${start}–${end}` : start
}

function hhmm(iso: string, locale?: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })
}

// ── Week-grid layout (agenda-surface.html A1 — the time plane) ──────────────
// A true week grid: a time gutter + one column per day, timed events positioned
// absolutely by start (top) with height proportional to duration, all-day items
// (and zero-duration deadline markers) in a top band. Pure + unit-testable.

export interface WeekDay {
  dateKey: string // YYYY-MM-DD (UTC)
  weekday: string // "Mon"
  dayNum: number  // 10
  isToday: boolean
}

/** `count` day columns starting at `fromIso` — the grid columns for the day (1) + week (7) views. */
export function gridDays(fromIso: string, count: number, todayKey: string, locale?: string): WeekDay[] {
  const start = new Date(fromIso)
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(start)
    d.setUTCDate(d.getUTCDate() + i)
    const dateKey = d.toISOString().slice(0, 10)
    return {
      dateKey,
      weekday: d.toLocaleDateString(locale, { weekday: 'short', timeZone: 'UTC' }),
      dayNum: d.getUTCDate(),
      isToday: dateKey === todayKey,
    }
  })
}

/** The 7 columns of the week starting at `fromIso` (the weekRange().from). */
export function weekDays(fromIso: string, todayKey: string, locale?: string): WeekDay[] {
  return gridDays(fromIso, 7, todayKey, locale)
}

/** An item belongs in the all-day band if it's all-day or a zero-duration marker
 *  (a deadline is a ▲ marker, not a timed block — A1 annotation 4). */
export function isBandItem(it: AgendaItem): boolean {
  return it.allDay || it.kind === 'deadline'
}

const hourFloat = (iso: string): number => {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return 0
  return d.getUTCHours() + d.getUTCMinutes() / 60
}

/** The visible hour window for the body: business hours [8,18] by default,
 *  expanded (clamped to [0,24]) so no timed event in the week is ever hidden. */
export function hourRange(items: AgendaItem[]): { start: number; end: number } {
  let start = 8
  let end = 18
  for (const it of items) {
    if (isBandItem(it)) continue
    const s = Math.floor(hourFloat(it.startsAt))
    const e = it.endsAt ? Math.ceil(hourFloat(it.endsAt)) : s + 1
    if (s < start) start = s
    if (e > end) end = e
  }
  return { start: Math.max(0, Math.min(start, 23)), end: Math.min(24, Math.max(end, start + 1)) }
}

export interface TimedBlock {
  item: AgendaItem
  topPct: number    // 0..100 of the body height
  heightPct: number
  colIndex: number  // overlap lane
  colCount: number  // lanes in this block's overlap cluster
}

/** Lay a single day's TIMED items into positioned blocks, packing overlapping
 *  events into side-by-side lanes (greedy interval colouring per overlap cluster). */
export function layoutDayTimed(dayItems: AgendaItem[], range: { start: number; end: number }): TimedBlock[] {
  const span = range.end - range.start || 1
  const timed = dayItems
    .filter((it) => !isBandItem(it))
    .map((it) => {
      const s = hourFloat(it.startsAt)
      const e = it.endsAt ? hourFloat(it.endsAt) : s + 0.5
      return { it, s, e: Math.max(e, s + 0.25) }
    })
    .sort((a, b) => a.s - b.s || a.e - b.e)

  const blocks: TimedBlock[] = []
  let cluster: typeof timed = []
  let clusterEnd = -Infinity
  const flush = () => {
    if (cluster.length === 0) return
    const laneEnds: number[] = [] // last end-time per lane
    const laneOf = new Map<(typeof cluster)[number], number>()
    for (const ev of cluster) {
      let lane = laneEnds.findIndex((end) => end <= ev.s)
      if (lane === -1) { lane = laneEnds.length; laneEnds.push(ev.e) }
      else laneEnds[lane] = ev.e
      laneOf.set(ev, lane)
    }
    const colCount = laneEnds.length
    for (const ev of cluster) {
      const top = ((ev.s - range.start) / span) * 100
      const height = ((ev.e - ev.s) / span) * 100
      blocks.push({
        item: ev.it,
        topPct: Math.max(0, Math.min(100, top)),
        heightPct: Math.max(2, Math.min(100 - Math.max(0, top), height)),
        colIndex: laneOf.get(ev) ?? 0,
        colCount,
      })
    }
    cluster = []
  }
  for (const ev of timed) {
    if (ev.s >= clusterEnd) flush()
    cluster.push(ev)
    clusterEnd = Math.max(clusterEnd, ev.e)
  }
  flush()
  return blocks
}

/** A 7-day [from,to) window — the UTC week (Mon-start) containing `ref`. */
export function weekRange(ref: Date): { from: string; to: string } {
  const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate()))
  const dow = (d.getUTCDay() + 6) % 7 // 0 = Monday
  d.setUTCDate(d.getUTCDate() - dow)
  const from = d.toISOString()
  const end = new Date(d)
  end.setUTCDate(end.getUTCDate() + 7)
  return { from, to: end.toISOString() }
}

// ── view modes (agenda-surface.html A1 toolbar · spec §13) — Day | Week | Month | Timeline ──

export type AgendaViewKind = 'day' | 'week' | 'month' | 'timeline'
export const AGENDA_VIEWS: readonly AgendaViewKind[] = ['day', 'week', 'month', 'timeline']

/** UTC midnight of a date. */
const utcMidnight = (ref: Date): Date => new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate()))

/** The anchor date for a view, `now` shifted by `offset` of the view's natural unit
 *  (day → 1d · week → 7d · month → 1 calendar month · timeline → 28d). Pure. */
export function anchorFor(view: AgendaViewKind, offset: number, now: Date): Date {
  const d = utcMidnight(now)
  if (view === 'month') d.setUTCMonth(d.getUTCMonth() + offset)
  else d.setUTCDate(d.getUTCDate() + offset * (view === 'week' ? 7 : view === 'timeline' ? 28 : 1))
  return d
}

/** The [from,to) data window for a view anchored at `ref`. Month returns the 6-week (42-day)
 *  Mon-start grid window covering ref's month, so every visible cell has data. Pure. */
export function viewRange(view: AgendaViewKind, ref: Date): { from: string; to: string } {
  if (view === 'week') return weekRange(ref)
  const d0 = utcMidnight(ref)
  if (view === 'day') {
    const to = new Date(d0); to.setUTCDate(to.getUTCDate() + 1)
    return { from: d0.toISOString(), to: to.toISOString() }
  }
  if (view === 'timeline') {
    const to = new Date(d0); to.setUTCDate(to.getUTCDate() + 28)
    return { from: d0.toISOString(), to: to.toISOString() }
  }
  // month — 6-week Mon-start grid covering ref's month
  const first = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1))
  const dow = (first.getUTCDay() + 6) % 7
  const gridStart = new Date(first); gridStart.setUTCDate(1 - dow)
  const gridEnd = new Date(gridStart); gridEnd.setUTCDate(gridStart.getUTCDate() + 42)
  return { from: gridStart.toISOString(), to: gridEnd.toISOString() }
}

/** The period label shown beside the nav (e.g. "Wed, Jun 10" · "Jun 8 – 14" · "June 2026"). */
export function periodLabel(view: AgendaViewKind, ref: Date, locale?: string): string {
  if (view === 'month') {
    return new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1))
      .toLocaleDateString(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' })
  }
  if (view === 'day') {
    return utcMidnight(ref).toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
  }
  const { from, to } = viewRange(view, ref)
  const end = new Date(to); end.setUTCDate(end.getUTCDate() - 1)
  const fmt = (iso: string) => new Date(iso).toLocaleDateString(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return `${fmt(from)} – ${fmt(end.toISOString())}`
}

export interface MonthCell {
  dateKey: string // YYYY-MM-DD (UTC)
  dayNum: number
  inMonth: boolean // belongs to the displayed month (vs. a leading/trailing spillover day)
  isToday: boolean
}

/** The 42 cells (6 weeks × 7 days, Mon-start) of the month grid for `monthRef`. Pure. */
export function monthGrid(monthRef: Date, todayKey: string): MonthCell[] {
  const { from } = viewRange('month', monthRef)
  const start = new Date(from)
  const month = monthRef.getUTCMonth()
  return Array.from({ length: 42 }, (_, i) => {
    const d = new Date(start); d.setUTCDate(start.getUTCDate() + i)
    const dateKey = d.toISOString().slice(0, 10)
    return { dateKey, dayNum: d.getUTCDate(), inMonth: d.getUTCMonth() === month, isToday: dateKey === todayKey }
  })
}
