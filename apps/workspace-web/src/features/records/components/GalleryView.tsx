// next-UX records-plane B2 · U2 — Gallery layout: a responsive card grid over the SAME list rows the
// table renders. Read presentation only (edits live in the table/board); each card leads with the title
// field and lists the remaining promoted fields via the shared cell registry.
import type { KeyboardEvent } from 'react'
import { Card, cn, EmptyState } from '@nomik/ui'
import { Database } from 'lucide-react'
import { renderFieldCell } from '../lib/fieldCell'
import { pickTitleField, rowTitle } from '@/shared/records-view/recordViews'
import { ProvenanceBadge } from './ProvenanceBadge'
import type { FieldDef, RecordListRow, RecordProvenance } from '../api/types'

export function GalleryView({ rows, fields, onOpen, provenance }: {
  rows: RecordListRow[]; fields: FieldDef[]; onOpen?: (id: string) => void; provenance?: Map<string, RecordProvenance>
}) {
  const title = pickTitleField(fields)
  const rest = fields.filter((f) => (f.sortable || f.filterable) && f.key !== title?.key)

  if (rows.length === 0) {
    return <EmptyState variant="bare" icon={Database} title="No records yet" description="Nothing to show in this gallery." />
  }

  return (
    <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Records gallery">
      {rows.map((r) => (
        <li key={r.id}>
        <Card
          padding="default"
          {...(onOpen ? {
            role: 'button', tabIndex: 0,
            'aria-label': `Open ${title ? String(rowTitle(r, title) ?? 'record') : 'record'}`,
            onClick: () => onOpen(r.id),
            onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(r.id) } },
          } : {})}
          className={cn(
            'outline-none transition-colors hover:border-border/80',
            onOpen && 'cursor-pointer focus-visible:ring-2 focus-visible:ring-ring',
          )}
        >
          <div className="mb-2 flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {title ? (renderFieldCell(rowTitle(r, title), title.type) ?? '—') : r.id}
            </span>
            <ProvenanceBadge actor={provenance?.get(r.id)?.actor} />
          </div>
          <dl className="space-y-1.5 text-sm">
            {rest.map((f) => (
              <div key={f.key} className="flex items-baseline justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{f.label ?? f.key}</dt>
                <dd className="min-w-0 truncate text-right">{renderFieldCell(r.values[f.key], f.type)}</dd>
              </div>
            ))}
          </dl>
        </Card>
        </li>
      ))}
    </ul>
  )
}
