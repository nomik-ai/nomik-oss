// next-UX records-plane §6 · U2 — INLINE editor for a typed `relation` field: a record-picker popover that
// links/unlinks target-type records for ONE relation (its fixed kind + targetType), used by BOTH the grid
// relation cell (mode='cell') and the detail-drawer relation field (mode='field'). This is the schema-field
// editor; the generic cross-type linker stays in RecordLinksSection (the Links tab) — different jobs.
//
// Only OUTGOING relations are editable here: an incoming edge ('in') is owned by the OTHER record (linking
// it would mean mutating that record's edges), so the callers render those read-only. Toggling is
// incremental (each click is its own link/unlink, optimistic with rollback) — unlike multi_select's
// set-replace — because that's exactly the record_link grain. A link/unlink invalidates both sides'
// computed/rollup cells (useLinkRecord/useUnlinkRecord), so the chips + any rollup converge after the write.
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Check, Link2, Plus, Search } from 'lucide-react'
import { Badge, cn, Input, Popover, PopoverContent, PopoverTrigger, Skeleton, type DataGridColumn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { pickTitleField } from '@/shared/records-view/recordViews'
import { flattenPages } from '@/shared/lib/listTable'
import type { RecordListRow } from '@/shared/records-view/types'
import { useLinkRecord, useUnlinkRecord, useObjectType, useRecordsList } from '../hooks/useRecords'
import type { FieldDef } from '../api/types'

/** A relation field's resolved linked record, as it arrives in the row's `computed` block. */
export interface RelationLink { id: string; title: string | null }

const labelOf = (id: string, titles: Map<string, string | null>): string => {
  const t = titles.get(id)
  return t && t.trim() ? t : id.slice(0, 8)
}

export function RelationEditor({ wsId, typeKey, recordId, field, links, mode }: {
  wsId: string
  typeKey: string
  recordId: string
  field: FieldDef
  links: RelationLink[]
  mode: 'cell' | 'field'
}) {
  const kind = field.relation?.kind ?? 'related'
  const targetType = field.relation?.targetType ?? ''
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [debouncedQ, setDebouncedQ] = useState('') // mirror RecordsSurface — one query per pause, not per keystroke
  useEffect(() => { const t = setTimeout(() => setDebouncedQ(q.trim()), 250); return () => clearTimeout(t) }, [q])
  const link = useLinkRecord(wsId, typeKey, recordId)
  const unlink = useUnlinkRecord(wsId, typeKey, recordId)

  // The optimistic selection — seeded from the server-resolved links, toggled locally so a click reflects
  // instantly while the link/unlink + invalidation round-trips. Reconcile to the server set only when it
  // ACTUALLY changes (keyed on a stable sorted id string, never the array identity → no setState loop). No
  // open/closed guard is needed: a user's OWN toggle changes `linkedKey` only after its write commits — by
  // which point `sel` already matches, so the reseed is a visual no-op (no flash, no yank); the only thing
  // it surfaces while open is a concurrent OTHER-session change, which is the truth worth showing.
  const linkedKey = useMemo(() => links.map((l) => l.id).slice().sort().join('|'), [links])
  const [sel, setSel] = useState<Set<string>>(() => new Set(links.map((l) => l.id)))
  useEffect(() => {
    setSel(new Set(linkedKey ? linkedKey.split('|') : []))
  }, [linkedKey])

  // Candidate records of the target type (search-enabled; only fetched while the popover is open).
  const ot = useObjectType(wsId, open ? targetType : '')
  const list = useRecordsList(wsId, targetType, open && !!targetType, null, [], 'all', debouncedQ)
  const titleKey = ot.data ? pickTitleField(ot.data.fields)?.key : undefined
  const candidates = useMemo(() => {
    const rows = flattenPages(list.data?.pages)
    return rows
      .filter((r) => !(targetType === typeKey && r.id === recordId)) // never offer a self-link
      .map((r) => ({ id: r.id, title: (titleKey && String(r.values[titleKey] ?? '')) || r.title || null }))
  }, [list.data, titleKey, targetType, typeKey, recordId])

  // Titles for the chips + the "currently linked" list: the server-resolved links + any loaded candidate.
  const titles = useMemo(() => {
    const m = new Map<string, string | null>()
    for (const l of links) m.set(l.id, l.title)
    for (const c of candidates) m.set(c.id, c.title)
    return m
  }, [links, candidates])

  const toggle = (id: string) => {
    const on = sel.has(id)
    setSel((prev) => { const n = new Set(prev); if (on) n.delete(id); else n.add(id); return n }) // optimistic
    const run = on ? unlink : link
    run.mutate({ relationKind: kind, toRecordId: id }, {
      onError: (err) => {
        setSel((prev) => { const n = new Set(prev); if (on) n.add(id); else n.delete(id); return n }) // rollback
        toast.error(on ? 'Couldn’t unlink' : 'Couldn’t link', { description: extractApiErrorMessage(err) })
      },
    })
  }

  const selectedIds = [...sel]
  const addable = candidates.filter((c) => !sel.has(c.id)) // the "link more" list (linked ones float to the top)

  // ── trigger ──────────────────────────────────────────────────────────────────
  const chips = (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {selectedIds.length === 0 ? (
        <span className="inline-flex items-center gap-1 text-muted-foreground">
          <Plus className="size-3" aria-hidden /> Link
        </span>
      ) : (
        selectedIds.map((id) => <Badge key={id} variant="secondary" className="max-w-[10rem] truncate">{labelOf(id, titles)}</Badge>)
      )}
    </span>
  )
  const trigger =
    mode === 'cell' ? (
      <button
        type="button"
        aria-label={`Edit ${field.label ?? field.key}`}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        className="-mx-1 flex min-w-0 max-w-full items-center rounded px-1 py-0.5 text-left hover:bg-muted/40"
      >
        {chips}
      </button>
    ) : (
      <button
        type="button"
        aria-label={`Edit ${field.label ?? field.key}`}
        className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-muted/40"
      >
        <span className="min-w-0 flex-1">{chips}</span>
        <Link2 className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
      </button>
    )

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(20rem,85vw)] p-0"
        onKeyDown={(e) => e.stopPropagation()} // keep grid roving-nav from firing while picking
      >
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <Input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`Search ${ot.data?.label ?? targetType ?? 'records'}…`}
            aria-label="Search records to link"
            className="h-7 border-0 bg-transparent px-0 text-sm focus-visible:ring-0"
          />
        </div>
        <div role="listbox" aria-multiselectable aria-label={field.label ?? field.key} className="max-h-64 overflow-y-auto p-1">
          {/* Currently-linked records first (checked) so they're always removable, regardless of search. */}
          {selectedIds.map((id) => (
            <OptionRow key={`sel-${id}`} label={labelOf(id, titles)} checked onClick={() => toggle(id)} />
          ))}
          {selectedIds.length > 0 && addable.length > 0 && <div className="my-1 border-t border-border/60" />}
          {list.isLoading ? (
            <div className="space-y-1 p-1" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} variant="block" className="h-7 w-full" />)}</div>
          ) : addable.length === 0 && selectedIds.length === 0 ? (
            <p className="px-2 py-2 text-sm text-muted-foreground">{targetType ? `No ${ot.data?.label ?? targetType} records.` : 'No target type.'}</p>
          ) : (
            addable.map((c) => <OptionRow key={c.id} label={c.title?.trim() || c.id.slice(0, 8)} checked={false} onClick={() => toggle(c.id)} />)
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function OptionRow({ label, checked, onClick }: { label: string; checked: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={checked}
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
    >
      <Check className={cn('size-4 shrink-0', checked ? 'text-signature' : 'opacity-0')} aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
    </button>
  )
}

/** An EDITABLE relation column for the DataGrid (the cell opens the record-picker popover). Used by
 *  RecordsSurface for outgoing relations on an unmanaged type; incoming/read-only relations keep the plain
 *  computedColumn renderer in lib/fieldCell. Read-only by construction otherwise (the value is computed). */
export function relationColumn(field: FieldDef, ctx: { wsId: string; typeKey: string }): DataGridColumn<RecordListRow> {
  return {
    id: field.key,
    header: field.label ?? field.key,
    sortable: false,
    cell: (row) => (
      <RelationEditor
        mode="cell"
        wsId={ctx.wsId}
        typeKey={ctx.typeKey}
        recordId={row.id}
        field={field}
        links={Array.isArray(row.computed?.[field.key]) ? (row.computed![field.key] as RelationLink[]) : []}
      />
    ),
  }
}
