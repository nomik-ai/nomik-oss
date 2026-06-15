// next-UX records-plane B2 · R7 "narrow" — the mobile card-list fallback for the records table. Below the
// md breakpoint the wide virtualized grid would horizontally scroll; instead each record renders as a
// tap-to-open card (title + its visible promoted fields + the agent provenance marker), read-only — edits
// happen in the detail drawer. Reuses the field cell renderers so cells look identical to the table; url/
// email render as plain text here (a live <a> can't nest inside the card's open <button>).
import { Database } from 'lucide-react'
import { Card, CardContent, EmptyState, Skeleton } from '@nomik/ui'
import { rowTitle } from '@/shared/records-view/recordViews'
import { formatFieldValue } from '@/shared/records-view/fieldFormat'
import { renderFieldCell } from '../lib/fieldCell'
import { ProvenanceBadge } from './ProvenanceBadge'
import type { FieldDef, RecordListRow, RecordProvenance } from '../api/types'

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === ''

export function RecordCardList({ rows, fields, titleField, provenance, loading, typeLabel, onOpen }: {
  rows: RecordListRow[]
  /** The non-title fields rendered under the heading (the table's visible promoted columns). */
  fields: FieldDef[]
  /** The identity field shown as each card's heading; its value comes from `rowTitle` (carries `row.title`). */
  titleField: FieldDef | null
  provenance?: Map<string, RecordProvenance>
  loading?: boolean
  typeLabel: string
  onOpen: (id: string) => void
}) {
  if (loading) {
    return <div className="space-y-2" aria-busy="true">{[0, 1, 2, 3].map((i) => <Skeleton key={i} variant="block" className="h-20 w-full" />)}</div>
  }
  if (rows.length === 0) {
    return <EmptyState variant="bare" icon={Database} title="No records yet" description={`Nothing in ${typeLabel} so far.`} />
  }
  const rest = fields.filter((f) => f.key !== titleField?.key)
  return (
    <ul className="space-y-2">
      {rows.map((r) => {
        const title = titleField ? formatFieldValue(rowTitle(r, titleField), titleField.type) : ''
        return (
          <li key={r.id}>
            <Card>
              <button type="button" onClick={() => onOpen(r.id)}
                className="block w-full rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <CardContent className="p-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{title || <span className="text-muted-foreground">Untitled</span>}</span>
                    <ProvenanceBadge actor={provenance?.get(r.id)?.actor} />
                  </div>
                  {rest.length > 0 && (
                    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                      {rest.map((f) => isEmpty(r.values[f.key]) ? null : (
                        <div key={f.key} className="contents">
                          <dt className="truncate text-code-xs uppercase tracking-wider text-muted-foreground">{f.label ?? f.key}</dt>
                          <dd className="min-w-0 truncate text-sm">
                            {f.type === 'url' || f.type === 'email'
                              ? <span className="truncate text-muted-foreground">{formatFieldValue(r.values[f.key], f.type)}</span>
                              : renderFieldCell(r.values[f.key], f.type)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </CardContent>
              </button>
            </Card>
          </li>
        )
      })}
    </ul>
  )
}
