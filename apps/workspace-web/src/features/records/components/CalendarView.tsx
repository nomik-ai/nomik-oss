// next-UX records-plane B2 · U2 — Calendar layout: a month grid placing records on their promoted
// date/datetime field. Read presentation over the SAME list rows. The bucketing is pure (recordViews.
// bucketByDate, Date-free); only the month-grid geometry here uses Date (UTC, so a 'YYYY-MM-DD' key
// never shifts a day across a timezone). Empty state when the type has no promoted date field.
import { useState } from 'react'
import { Button, Card, EmptyState } from '@nomik/ui'
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react'
import { renderFieldCell } from '../lib/fieldCell'
import { bucketByDate, pickTitleField, pickDateField, rowTitle } from '@/shared/records-view/recordViews'
import type { FieldDef, RecordListRow } from '../api/types'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const iso = (y: number, m: number, d: number) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`

export function CalendarView({ rows, fields, onOpen, dateFieldKey }: { rows: RecordListRow[]; fields: FieldDef[]; onOpen?: (id: string) => void; dateFieldKey?: string }) {
  // The date/datetime field a saved view places on; falls back to the first promoted date field.
  const dateField = (dateFieldKey ? fields.find((f) => (f.type === 'date' || f.type === 'datetime') && f.key === dateFieldKey) : undefined) ?? pickDateField(fields)
  const titleField = pickTitleField(fields)
  const byDay = dateField ? bucketByDate(rows, dateField) : new Map<string, RecordListRow[]>()

  // Open on the month of the earliest record (so the grid lands on data), else the latest 'YYYY-MM'.
  const firstKey = [...byDay.keys()].sort()[0]
  const [ym, setYm] = useState<{ y: number; m: number }>(() => {
    const base = firstKey ?? iso(2026, 0, 1)
    return { y: Number(base.slice(0, 4)), m: Number(base.slice(5, 7)) - 1 }
  })

  if (!dateField) {
    return <EmptyState variant="bare" icon={CalendarDays} title="No date field to place on"
      description="This type has no sortable/filterable date field, so there's nothing for a calendar to lay out." />
  }

  const firstDow = new Date(Date.UTC(ym.y, ym.m, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(ym.y, ym.m + 1, 0)).getUTCDate()
  const cells: (number | null)[] = [...Array(firstDow).fill(null), ...Array.from({ length: daysInMonth }, (_, i) => i + 1)]
  while (cells.length % 7 !== 0) cells.push(null)
  const step = (delta: number) => setYm(({ y, m }) => { const n = m + delta; return { y: y + Math.floor(n / 12), m: ((n % 12) + 12) % 12 } })

  return (
    <Card>
      <div className="flex items-center justify-between border-b border-border px-4 py-2">
        <h3 className="text-sm font-medium">{MONTHS[ym.m]} {ym.y}</h3>
        <div className="flex gap-1">
          <Button size="xs" variant="ghost" aria-label="Previous month" onClick={() => step(-1)}><ChevronLeft className="size-4" /></Button>
          <Button size="xs" variant="ghost" aria-label="Next month" onClick={() => step(1)}><ChevronRight className="size-4" /></Button>
        </div>
      </div>
      <div className="grid grid-cols-7 border-b border-border bg-muted/30 text-code-xs text-muted-foreground">
        {DOW.map((d) => <div key={d} className="px-2 py-1 text-center font-medium">{d}</div>)}
      </div>
      <div className="grid grid-cols-7">
        {cells.map((day, i) => {
          const key = day ? iso(ym.y, ym.m, day) : null
          const recs = key ? byDay.get(key) ?? [] : []
          return (
            <div key={i} className="min-h-20 border-b border-r border-border/60 p-1 last:border-r-0 [&:nth-child(7n)]:border-r-0">
              {day && <div className="px-1 text-code-xs text-muted-foreground">{day}</div>}
              <ul className="space-y-1">
                {recs.map((r) => (
                  <li key={r.id}>
                    <button type="button" onClick={() => onOpen?.(r.id)} disabled={!onOpen}
                      title={titleField ? String(rowTitle(r, titleField) ?? '') : r.id}
                      className="block w-full truncate rounded bg-secondary px-1.5 py-0.5 text-left text-code-xs text-secondary-foreground outline-none hover:bg-secondary/80 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default">
                      {titleField ? (renderFieldCell(rowTitle(r, titleField), titleField.type) ?? '—') : r.id}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )
        })}
      </div>
    </Card>
  )
}
