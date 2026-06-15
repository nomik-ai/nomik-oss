// Agenda surface (A2) — the time-plane renderer with a Day | Week | Month | Timeline switcher
// (agenda-surface.html A1 toolbar · spec §13). Week/Day = a true time grid (gutter + day columns,
// timed events positioned by start, all-day + deadline markers in a top band); Month = a 6-week
// calendar grid with per-day chips; Timeline = a chronological grouped-by-day list. Read-only in A2
// (write-back lands in A3). Masked (personal) events render as an italic "(busy)" with a lock glyph
// — the §6 free-busy treatment. @nomik/ui primitives + T5 tokens only (no hex).
import { useState } from 'react'
import { Bot, CalendarDays, ChevronLeft, ChevronRight, Lock, Plus } from 'lucide-react'
import { Button, EmptyState, PageHeader, Skeleton, StateBanner, cn } from '@nomik/ui'
import { useAgenda } from '../hooks/useAgenda'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { useFormatters } from '@/shared/intl'
import {
  gridDays, hourRange, layoutDayTimed, isBandItem, itemTime, kindMeta, groupByDay, monthGrid,
  viewRange, anchorFor, periodLabel, AGENDA_VIEWS,
  type KindTone, type AgendaViewKind, type WeekDay, type MonthCell, type AgendaDay,
} from '../lib/agendaView'
import type { AgendaItem } from '../api/types'
import { AgendaEventComposer } from './AgendaEventComposer'
import { AgendaEventDetail } from './AgendaEventDetail'

// Real calendar events open the detail drawer — full detail for an entitled viewer, or a safe
// "(busy)" panel for a masked personal event (clicking still explains "this is private, shown as
// busy" rather than doing nothing — the server-side mask means no detail leaks either way). The
// other kinds (runs/approvals/deadlines) are read-through projections of other surfaces, not here.
const isOpenable = (it: AgendaItem) => it.kind === 'event'
type OpenFn = (it: AgendaItem) => void

const HOUR_PX = 44

// Kind → T5 semantic tokens (never raw hex). event=brand, run=ghost, approval=warning,
// deadline=consequential-red, reminder=accent. Used by the band chips, timed blocks + lists.
const TONE_CLS: Record<KindTone, string> = {
  event: 'border-primary/40 bg-primary/10 text-primary',
  run: 'border-border bg-muted text-muted-foreground',
  approval: 'border-warning/40 bg-warning-tint text-warning',
  reminder: 'border-border bg-accent text-accent-foreground',
  deadline: 'border-destructive/40 bg-destructive-tint text-destructive',
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export function AgendaView({ wsId }: { wsId: string }) {
  const { ctx } = useFormatters()
  const [view, setView] = useState<AgendaViewKind>('week')
  const [offset, setOffset] = useState(0)
  const now = new Date()
  const anchor = anchorFor(view, offset, now)
  const { from, to } = viewRange(view, anchor)
  const limit = view === 'month' || view === 'timeline' ? 500 : 200
  const query = useAgenda(wsId, { from, to, limit }, !!wsId)

  const items = query.data?.items ?? []
  const todayKey = now.toISOString().slice(0, 10)
  const setViewReset = (v: AgendaViewKind) => { setView(v); setOffset(0) }

  const [composing, setComposing] = useState(false)
  const [openEventId, setOpenEventId] = useState<string | null>(null)
  const onOpen: OpenFn = (it) => setOpenEventId(it.source.refId) // refId = the raw event uuid the detail/write endpoints key on

  return (
    <div className="w-full px-4 py-8 sm:px-6">
      <PageHeader
        title="Agenda"
        icon={CalendarDays}
        description="Your time across calendars, scheduled runs, approvals and deadlines."
      />

      {/* toolbar — view switcher + period nav (agenda-surface.html A1) + new-event CTA */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="inline-flex rounded-md border border-border p-0.5" role="group" aria-label="Agenda view">
          {AGENDA_VIEWS.map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => setViewReset(v)}
              aria-pressed={view === v}
              className={cn(
                'rounded px-2.5 py-1 text-xs font-medium capitalize transition-colors',
                view === v ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {v}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <Button variant="outline" size="sm" onClick={() => setOffset((o) => o - 1)} aria-label="Previous"><ChevronLeft className="size-4" /></Button>
          <Button variant="outline" size="sm" onClick={() => setOffset(0)}>Today</Button>
          <Button variant="outline" size="sm" onClick={() => setOffset((o) => o + 1)} aria-label="Next"><ChevronRight className="size-4" /></Button>
        </div>
        <span className="ml-1 text-sm tabular-nums text-muted-foreground">{periodLabel(view, anchor, ctx.locale)}</span>
        <Button size="sm" className="ml-auto" onClick={() => setComposing(true)}><Plus className="mr-1 size-4" /> New event</Button>
      </div>

      {/* Period/view switches keep the prior window on screen (global keepPreviousData)
          and flag isPlaceholderData until the new window lands — the shared scope-pending
          fade + aria-busy is the "refreshing" affordance (matches Board/Goals/Records). */}
      <div className={cn('mt-6', scopePendingClass(query.isPlaceholderData))} aria-busy={query.isPlaceholderData}>
        {query.isLoading ? (
          <Skeleton className="h-[420px] w-full rounded-lg" />
        ) : query.isError ? (
          <StateBanner
            tone="error"
            title="Couldn't load your agenda"
            body="The time-plane request failed. Retry in a moment."
            action={{ label: 'Retry', onClick: () => { void query.refetch() } }}
          />
        ) : items.length === 0 ? (
          <EmptyState
            icon={CalendarDays}
            title={`Nothing scheduled ${view === 'day' ? 'today' : view === 'month' ? 'this month' : 'in this window'}`}
            description="Connected calendars, scheduled workflows, approvals and deadlines will appear here."
            action={<Button size="sm" onClick={() => setComposing(true)}><Plus className="mr-1 size-4" /> New event</Button>}
          />
        ) : view === 'month' ? (
          <MonthView cells={monthGrid(anchor, todayKey)} items={items} onOpen={onOpen} />
        ) : view === 'timeline' ? (
          <TimelineView days={groupByDay(items, ctx.locale)} onOpen={onOpen} />
        ) : (
          <ColumnsGrid cols={gridDays(from, view === 'day' ? 1 : 7, todayKey, ctx.locale)} items={items} onOpen={onOpen} />
        )}
      </div>

      {composing && <AgendaEventComposer wsId={wsId} onClose={() => setComposing(false)} />}
      {openEventId && <AgendaEventDetail wsId={wsId} eventId={openEventId} onClose={() => setOpenEventId(null)} />}
    </div>
  )
}

// ── Day/Week grid — a time gutter + N day columns (1 = day view, 7 = week view) ──
function ColumnsGrid({ cols, items, onOpen }: { cols: WeekDay[]; items: AgendaItem[]; onOpen: OpenFn }) {
  const range = hourRange(items)
  const span = range.end - range.start || 1
  const bodyH = span * HOUR_PX
  const hours = Array.from({ length: span }, (_, i) => range.start + i)
  const itemsForDay = (dateKey: string) => items.filter((it) => it.startsAt.slice(0, 10) === dateKey)
  const template = `48px repeat(${cols.length}, minmax(0, 1fr))`

  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <div className={cols.length > 1 ? 'min-w-[680px]' : ''}>
        <div className="grid border-b border-border bg-muted/30" style={{ gridTemplateColumns: template }}>
          <div aria-hidden />
          {cols.map((c) => (
            <div key={c.dateKey} className="border-l border-border px-2 py-1.5 text-center">
              <div className="text-label-xs uppercase tracking-wide text-muted-foreground">{c.weekday}</div>
              <div className={cn('text-sm font-semibold tabular-nums', c.isToday ? 'text-primary' : 'text-foreground')}>{c.dayNum}</div>
            </div>
          ))}
        </div>

        <div className="grid border-b border-border" style={{ gridTemplateColumns: template }}>
          <div className="py-1 pr-1 text-right font-mono text-label-xs text-muted-foreground">all-day</div>
          {cols.map((c) => (
            <div key={c.dateKey} className="min-h-7 space-y-1 border-l border-border p-1">
              {itemsForDay(c.dateKey).filter(isBandItem).map((it) => <AgendaChip key={it.id} item={it} onOpen={isOpenable(it) ? () => onOpen(it) : undefined} />)}
            </div>
          ))}
        </div>

        <div className="grid" style={{ gridTemplateColumns: template, height: bodyH }}>
          <div className="relative">
            {hours.map((h, i) => (
              <div key={h} className="absolute right-1 -translate-y-1/2 font-mono text-label-xs text-muted-foreground" style={{ top: (i / span) * 100 + '%' }}>
                {String(h).padStart(2, '0')}:00
              </div>
            ))}
          </div>
          {cols.map((c) => {
            const blocks = layoutDayTimed(itemsForDay(c.dateKey), range)
            return (
              <div key={c.dateKey} className={cn('relative border-l border-border', c.isToday && 'bg-primary/[0.03]')}>
                {hours.map((h, i) => (
                  <div key={h} className="absolute inset-x-0 border-t border-border/50" style={{ top: (i / span) * 100 + '%' }} aria-hidden />
                ))}
                {blocks.map((b) => (
                  <AgendaBlock
                    key={b.item.id}
                    item={b.item}
                    onOpen={isOpenable(b.item) ? () => onOpen(b.item) : undefined}
                    style={{
                      top: b.topPct + '%',
                      height: b.heightPct + '%',
                      left: `calc(${(b.colIndex / b.colCount) * 100}% + 2px)`,
                      width: `calc(${100 / b.colCount}% - 4px)`,
                    }}
                  />
                ))}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ── Month grid — 6 weeks × 7 days, per-day chips (truncated with "+N more") ──
function MonthView({ cells, items, onOpen }: { cells: MonthCell[]; items: AgendaItem[]; onOpen: OpenFn }) {
  const itemsForDay = (dateKey: string) => items.filter((it) => it.startsAt.slice(0, 10) === dateKey)
  return (
    <div className="overflow-x-auto rounded-lg border border-border">
      <div className="min-w-[680px]">
        <div className="grid grid-cols-7 border-b border-border bg-muted/30">
          {DOW.map((d) => (
            <div key={d} className="border-l border-border px-2 py-1.5 text-center text-label-xs uppercase tracking-wide text-muted-foreground first:border-l-0">{d}</div>
          ))}
        </div>
        <div className="grid grid-cols-7">
          {cells.map((c, i) => {
            const dayItems = itemsForDay(c.dateKey)
            return (
              <div key={c.dateKey} className={cn('min-h-[92px] border-b border-l border-border p-1', i % 7 === 0 && 'border-l-0', !c.inMonth && 'bg-muted/20')}>
                <div className={cn('mb-1 text-right text-label-xs tabular-nums', c.isToday ? 'font-semibold text-primary' : c.inMonth ? 'text-foreground' : 'text-muted-foreground/60')}>{c.dayNum}</div>
                <div className="space-y-0.5">
                  {dayItems.slice(0, 3).map((it) => <AgendaChip key={it.id} item={it} onOpen={isOpenable(it) ? () => onOpen(it) : undefined} />)}
                  {dayItems.length > 3 && <div className="px-1 text-label-xs text-muted-foreground">+{dayItems.length - 3} more</div>}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ── Timeline — a chronological grouped-by-day list (every source, one stream) ──
function TimelineView({ days, onOpen }: { days: AgendaDay[]; onOpen: OpenFn }) {
  const { ctx } = useFormatters()
  return (
    <div className="divide-y divide-border rounded-lg border border-border">
      {days.map((d) => (
        <div key={d.dateKey} className="p-3">
          <div className="mb-2 text-label-xs font-semibold uppercase tracking-wide text-muted-foreground">{d.label}</div>
          <ul className="space-y-1.5">
            {d.items.map((it) => {
              const open = isOpenable(it) ? () => onOpen(it) : undefined
              return (
                <li key={it.id}>
                  <button type="button" disabled={!open} onClick={open}
                    className={cn('flex w-full items-center gap-2 rounded text-left text-sm', open && 'cursor-pointer hover:bg-muted/40', !open && 'cursor-default')}>
                    <span className="w-24 shrink-0 font-mono text-label-xs tabular-nums text-muted-foreground">{itemTime(it, ctx.locale)}</span>
                    <span className={cn('flex min-w-0 items-center gap-1', it.masked && 'italic text-muted-foreground')}>
                      {it.masked && <Lock className="size-3 shrink-0" aria-label="Private — shown as busy" />}
                      {it.proposed && <Bot className="size-3 shrink-0 text-primary" aria-label="Agent proposal pending" />}
                      <span className="truncate">{it.title}</span>
                    </span>
                    <span className={cn('ml-auto shrink-0 rounded border px-1.5 py-0.5 text-label-xs font-medium', TONE_CLS[kindMeta(it.kind).tone])}>
                      {kindMeta(it.kind).label}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

// A positioned timed-event block inside a day column. Interactive (a button) when openable; a held
// agent proposal renders dashed + 🤖 (the spec's "pending push" treatment, agenda-surface.html A3).
function AgendaBlock({ item, style, onOpen }: { item: AgendaItem; style: React.CSSProperties; onOpen?: () => void }) {
  const { ctx } = useFormatters()
  const tone = kindMeta(item.kind).tone
  const Tag = onOpen ? 'button' : 'div'
  return (
    <Tag
      {...(onOpen ? { type: 'button' as const, onClick: onOpen } : {})}
      style={style}
      title={`${itemTime(item, ctx.locale)} · ${item.title}`}
      className={cn('absolute overflow-hidden rounded-md border px-1.5 py-1 text-left', TONE_CLS[tone],
        item.proposed && 'border-dashed', onOpen && 'cursor-pointer hover:ring-1 hover:ring-ring')}
    >
      <div className="truncate text-label-xs tabular-nums opacity-80">{itemTime(item, ctx.locale)}</div>
      <div className={cn('flex items-center gap-1 truncate text-xs font-medium', item.masked && 'italic opacity-80')}>
        {item.masked && <Lock className="size-3 shrink-0" aria-label="Private — shown as busy" />}
        {item.proposed && <Bot className="size-3 shrink-0" aria-label="Agent proposal pending" />}
        <span className="truncate">{item.title}</span>
      </div>
    </Tag>
  )
}

// An all-day / deadline / month chip. Interactive (a button) when openable.
function AgendaChip({ item, onOpen }: { item: AgendaItem; onOpen?: () => void }) {
  const tone = kindMeta(item.kind).tone
  const Tag = onOpen ? 'button' : 'div'
  return (
    <Tag
      {...(onOpen ? { type: 'button' as const, onClick: onOpen } : {})}
      title={`${kindMeta(item.kind).label} · ${item.title}`}
      className={cn('flex w-full items-center gap-1 truncate rounded border px-1.5 py-0.5 text-left text-label-xs font-medium', TONE_CLS[tone],
        item.proposed && 'border-dashed', onOpen && 'cursor-pointer hover:ring-1 hover:ring-ring')}
    >
      {item.masked && <Lock className="size-3 shrink-0" aria-label="Private — shown as busy" />}
      {item.proposed && <Bot className="size-3 shrink-0" aria-label="Agent proposal pending" />}
      <span className="truncate">{item.title}</span>
    </Tag>
  )
}
