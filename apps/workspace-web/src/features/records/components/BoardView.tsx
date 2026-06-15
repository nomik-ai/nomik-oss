// next-UX records-plane B2 · U2 — Board (kanban) layout: lanes grouped by a promoted single_select.
// Moving a card WRITES the group field back (read-merge-write, via the parent's onMove → useUpdateRecord),
// so the board is a real editing surface, not just a view. Two equal interaction paths, no extra deps:
// pointer = native HTML5 drag-and-drop; keyboard = focus a card + ←/→ to shift lanes (focus follows the
// card across the move so moves chain). Lanes come from the pure recordViews.groupByField.
import { useEffect, useState } from 'react'
import { Card, cn, EmptyState } from '@nomik/ui'
import { Columns3 } from 'lucide-react'
import { renderFieldCell } from '../lib/fieldCell'
import { groupByField, pickGroupField, pickTitleField, rowTitle, UNCATEGORIZED } from '@/shared/records-view/recordViews'
import { ProvenanceBadge } from './ProvenanceBadge'
import type { FieldDef, RecordListRow, RecordProvenance } from '../api/types'

export function BoardView({
  rows, fields, onMove, onOpen, provenance, groupFieldKey,
}: {
  rows: RecordListRow[]
  fields: FieldDef[]
  /** Persist a card's new lane. `value` is the option key, or null for the Uncategorized lane. */
  onMove: (rowId: string, value: string | null) => void
  /** Open a card's detail drawer (click or Enter). */
  onOpen?: (rowId: string) => void
  provenance?: Map<string, RecordProvenance>
  /** The single_select field to group lanes by (a saved view's choice); falls back to the first
   *  promoted single_select when absent or no longer valid. */
  groupFieldKey?: string
}) {
  const groupField = (groupFieldKey ? fields.find((f) => f.key === groupFieldKey && f.type === 'single_select') : undefined) ?? pickGroupField(fields)
  const titleField = pickTitleField(fields)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overKey, setOverKey] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)

  // After a keyboard move the card remounts in its new lane — re-focus it so moves can chain.
  useEffect(() => {
    if (!focusId) return
    document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(focusId)}"]`)?.focus()
    setFocusId(null)
  }, [focusId, rows])

  if (!groupField) {
    return <EmptyState variant="bare" icon={Columns3} title="No status field to group by"
      description="A board needs a sortable/filterable single-select field (e.g. a stage or status) to form its lanes." />
  }

  const lanes = groupByField(rows, groupField)
  const laneValue = (key: string) => (key === UNCATEGORIZED ? null : key)
  const cardFields = fields
    .filter((f) => (f.sortable || f.filterable) && f.key !== groupField.key && f.key !== titleField?.key)
    .slice(0, 3)

  const nudge = (rowId: string, fromIdx: number, dir: -1 | 1) => {
    const to = fromIdx + dir
    if (to < 0 || to >= lanes.length) return
    setFocusId(rowId)
    onMove(rowId, laneValue(lanes[to].key))
  }

  return (
    <div className="flex gap-3 overflow-x-auto pb-2" aria-label={`Board grouped by ${groupField.label ?? groupField.key}`}>
      {lanes.map((lane, li) => (
        <section
          key={lane.key}
          aria-label={`${lane.label} (${lane.rows.length})`}
          className={cn('flex w-64 shrink-0 flex-col rounded-lg border border-border bg-muted/20', overKey === lane.key && 'ring-2 ring-ring')}
          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOverKey(lane.key) }}
          onDragLeave={() => setOverKey((k) => (k === lane.key ? null : k))}
          onDrop={(e) => {
            e.preventDefault()
            const id = e.dataTransfer.getData('text/plain')
            if (id) onMove(id, laneValue(lane.key))
            setDragId(null); setOverKey(null)
          }}
        >
          <header className="flex items-center justify-between border-b border-border px-3 py-2 text-sm font-medium">
            <span className="truncate">{lane.label}</span>
            <span className="text-muted-foreground">{lane.rows.length}</span>
          </header>
          <ul className="flex min-h-16 flex-col gap-2 p-2">
            {lane.rows.map((r) => (
              <li key={r.id}>
              <Card
                padding="none"
                data-card-id={r.id}
                draggable
                tabIndex={0}
                aria-label={`${titleField ? String(rowTitle(r, titleField) ?? 'Untitled') : r.id}, in ${lane.label}. Enter opens it; left/right arrows move it between lanes.`}
                className={cn(
                  'cursor-grab rounded-md p-2.5 text-sm shadow-xs outline-none',
                  'focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing hover:border-border/70',
                  dragId === r.id && 'opacity-50',
                )}
                onClick={() => onOpen?.(r.id)}
                onDragStart={(e) => { e.dataTransfer.setData('text/plain', r.id); e.dataTransfer.effectAllowed = 'move'; setDragId(r.id) }}
                onDragEnd={() => { setDragId(null); setOverKey(null) }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowRight') { e.preventDefault(); nudge(r.id, li, 1) }
                  else if (e.key === 'ArrowLeft') { e.preventDefault(); nudge(r.id, li, -1) }
                  else if (e.key === 'Enter') { e.preventDefault(); onOpen?.(r.id) }
                }}
              >
                <div className="mb-1 flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {titleField ? (renderFieldCell(rowTitle(r, titleField), titleField.type) ?? '—') : r.id}
                  </span>
                  <ProvenanceBadge actor={provenance?.get(r.id)?.actor} />
                </div>
                {cardFields.map((f) => (
                  <div key={f.key} className="flex items-baseline justify-between gap-2 text-code-xs text-muted-foreground">
                    <span>{f.label ?? f.key}</span>
                    <span className="min-w-0 truncate text-right text-foreground">{renderFieldCell(r.values[f.key], f.type)}</span>
                  </div>
                ))}
              </Card>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
