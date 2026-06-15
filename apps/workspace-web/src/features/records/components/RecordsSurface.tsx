import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { Database, Plus, X, Check, PanelRight, Pencil, Sparkles, Upload } from 'lucide-react'
import {
  Button, Card, CardContent, cn, DataGrid, EmptyState, Icon, Input, SearchInput, SimpleSelect, Skeleton, StateBanner, TooltipHint,
  type DataGridColumn,
} from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { useMemberContext } from '@/features/member-context/hooks/useMemberContext'
import { useMediaQuery } from '@/shared/hooks/useMediaQuery'
import { pickGroupField, pickDateField, pickTitleField, rowTitle } from '@/shared/records-view/recordViews'
import { isCompleteFilter } from '../lib/filterOps'
import { promotedColumns, computedColumn, fieldColumn, type EditHandle } from '../lib/fieldCell'
import { relationColumn } from './RelationEditor'
import { decodeViewConfig, encodeViewConfig, defaultSort, reconcileSort, nextSort, flattenPages, type ViewSort, type RecordFilter, type FilterMatch } from '../lib/viewConfig'
import { useObjectType, useRecordsList, useViews, useCreateView, useUpdateView, useDeleteView, useUpdateRecord, useRecordProvenance } from '../hooks/useRecords'
import { useRecordsRealtime } from '../hooks/useRecordsRealtime'
import { FilterBuilder } from './FilterBuilder'
import { CsvImportDialog } from './CsvImportDialog'
import { RecordCardList } from './RecordCardList'
import { LayoutSwitcher } from './LayoutSwitcher'
import { BoardView } from './BoardView'
import { CalendarView } from './CalendarView'
import { GalleryView } from './GalleryView'
import { FormView } from './FormView'
import { RecordDetailDrawer, RecordFullView } from './RecordDetailDrawer'
import { ProvenanceBadge } from './ProvenanceBadge'
import { FieldsControl } from './FieldsControl'
import { RecordsGovernanceRail } from './RecordsGovernanceRail'
import type { FieldDef, ObjectType, RecordListRow, SavedView, ViewKind } from '../api/types'

// next-UX records-plane B2 — the reusable, TYPE-BOUND records surface for ONE object_type: a single
// toolbar row (saved-view pills + layout switcher | search/filter/fields · import · autonomy chip ·
// save-view), the active layout, and the URL-addressed record detail (?r= side peek / &rv=full full
// page — UX-SPEC §8.1). The generic /records browser (RecordsBrowserPage) wraps it with a type picker
// and `fill` (viewport-filling grid); the suite modules (CRM/Finance/Support) embed it directly bound
// to their type (contact/invoice/ticket) inside a FeatureGate. Pure consumer of
// /v1/workspaces/:id/records via recordsApi/useRecords — no per-module API. See
// docs/specs/RECORDS-SUITE-UNIFICATION-SPEC.md.

/** Optional "this type isn't registered yet" affordance — a module passes its own enable copy + the
 *  defineObjectType call; rendered in place of the generic empty state when getObjectType 404s. */
export interface RecordsSurfaceSetup {
  title: string
  description: string
  cta: string
  onEnable: () => void
  isEnabling?: boolean
}

export function RecordsSurface({ wsId, objectType, setup, fill, onOpenRecord }: { wsId: string; objectType: string; setup?: RecordsSurfaceSetup; fill?: boolean; onOpenRecord?: (recordId: string) => void }) {
  useRecordsRealtime(wsId, objectType) // §7.4 — live-update this view when any record write lands in the workspace
  const { data: type, isLoading, isError, refetch } = useObjectType(wsId, objectType)
  const isOwner = useMemberContext().data?.profile.role === 'founder' // enabling a module = defineObjectType (owner-gated)
  if (isLoading) {
    return (
      <div className="space-y-2" aria-busy="true" aria-label="Loading records">
        {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} variant="block" className="h-11 w-full" />)}
      </div>
    )
  }
  if (isError) {
    return (
      <StateBanner tone="error" title="Couldn’t load records"
        body="Something went wrong reaching this workspace’s records." action={{ label: 'Retry', onClick: () => { void refetch() } }} />
    )
  }
  if (!type) {
    // Not registered yet. A module supplies its own "Enable {module}" setup; the generic browser falls
    // back to the neutral "pick another type / enable a module" empty.
    if (setup) {
      // Enabling a module registers an object_type (owner-gated). A non-owner sees a read-only explainer
      // instead of an Enable button that would 403 (predictive no-permission state, wireframe R7).
      return (
        <EmptyState
          className="mt-2" icon={Sparkles} title={setup.title}
          description={isOwner ? setup.description : `${setup.description} Ask a workspace owner to enable it.`}
          action={isOwner ? (
            <Button onClick={setup.onEnable} disabled={setup.isEnabling}>
              <Icon icon={Sparkles} size="xs" className="mr-1" /> {setup.isEnabling ? 'Enabling…' : setup.cta}
            </Button>
          ) : undefined}
        />
      )
    }
    return (
      <EmptyState icon={Database} title={`No “${objectType}” records here yet`}
        description={`This workspace hasn’t registered the “${objectType}” type. Pick another type above, or enable the matching module (e.g. CRM for contacts).`} />
    )
  }
  return <RecordsTable wsId={wsId} type={type} fill={fill} onOpenRecord={onOpenRecord} />
}

function RecordsTable({ wsId, type, fill, onOpenRecord }: { wsId: string; type: ObjectType; fill?: boolean; onOpenRecord?: (recordId: string) => void }) {
  // §7.1 managed type — a platform module owns its rows (generic writes 403 server-side), so every
  // write affordance here (inline cells, board drag, form create, import, revoke) renders read-only.
  const managed = !!type.managed
  const baseSort = useMemo(() => defaultSort(type.fields), [type.fields])
  const filterable = useMemo(() => type.fields.filter((f) => f.filterable), [type.fields])
  const [sort, setSort] = useState<ViewSort | null>(baseSort)
  const [filters, setFilters] = useState<RecordFilter[]>([])
  const [match, setMatch] = useState<FilterMatch>('all')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [activeViewId, setActiveViewId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editingCell, setEditingCell] = useState<{ rowId: string; colId: string } | null>(null)
  const [layout, setLayout] = useState<ViewKind>('table')
  // UX-SPEC §8 — the open record lives in the URL (?r=<id>, +&rv=full for the full page), Notion-style:
  // shareable, restorable on refresh, and the browser back button closes/steps the peek.
  const [searchParams, setSearchParams] = useSearchParams()
  const openId = searchParams.get('r')
  const recordView = searchParams.get('rv')
  const setRecordParams = useCallback((id: string | null, view?: 'full') => {
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev)
      if (id) { p.set('r', id); if (view === 'full') p.set('rv', 'full'); else p.delete('rv') }
      else { p.delete('r'); p.delete('rv') }
      return p
      // One history entry per opened-from-closed peek (Back closes it). Switching records, expand/
      // collapse, and close all REPLACE — peeking through 10 rows must not cost 10 Back presses.
    }, { replace: !(id && !openId) })
  }, [setSearchParams, openId])
  // A host (e.g. Finance) can route record opens to its OWN detail surface; default = the URL-addressed
  // peek/full drawer. Close (id=null) always clears the URL params here.
  const setOpenId = useCallback((id: string | null) => {
    if (id && onOpenRecord) { onOpenRecord(id); return }
    setRecordParams(id)
  }, [setRecordParams, onOpenRecord])
  const [importing, setImporting] = useState(false)
  const isNarrow = useMediaQuery('(max-width: 767px)') // below md → the table becomes a mobile card-list (R7)
  const [visibleFields, setVisibleFields] = useState<string[]>([]) // [] = all visible (§4 visibleFields)
  const [groupFieldKey, setGroupFieldKey] = useState<string | null>(null) // kanban group field; null = auto-pick
  const [dateFieldKey, setDateFieldKey] = useState<string | null>(null) // calendar date field; null = auto-pick

  // `sort`/filters validated against the LIVE schema before they reach the query. `sort` is seeded once via
  // useState from the schema present at mount, but the persisted React Query cache can rehydrate a pre-rename
  // object_type (name→title in the CRM/goals/board cutovers) — a seeded sort/filter on a since-renamed field
  // would then be sent verbatim and 422 the list forever (useState never re-derives). reconcileSort self-heals
  // to the current default; activeFilters drops absent-field clauses. Saved-view drift still surfaces below.
  const fieldKeySet = useMemo(() => new Set(type.fields.map((f) => f.key)), [type.fields])
  const effectiveSort = useMemo(() => reconcileSort(sort, type.fields), [sort, type.fields])

  const viewsQ = useViews(wsId, type.key, true)
  const views = viewsQ.data ?? []
  // Debounce the search box → one query per pause, not per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search.trim()), 250)
    return () => clearTimeout(t)
  }, [search])
  // Only COMPLETE filters (a half-typed builder row shouldn't reset the grid, §4) on a field the LIVE schema
  // still promotes reach the engine — a stale saved/cached filter field 422s the same way a stale sort does.
  const activeFilters = useMemo(() => filters.filter((f) => isCompleteFilter(f) && fieldKeySet.has(f.field)), [filters, fieldKeySet])
  const list = useRecordsList(wsId, type.key, true, effectiveSort, activeFilters, match, debouncedSearch)
  const rows = flattenPages(list.data?.pages)
  // §7.4 provenance — last-writer per loaded row, for the "an agent did this" marker (cyan, agent-only).
  const provenance = useRecordProvenance(wsId, type.key, rows.map((r) => r.id)).data

  // One mutation serves both surfaces: the table's inline cell edit AND the board's drag/keyboard move
  // (both are read-merge-write on a single field). The active view (fields + live filters/match) lets a
  // commit that pushes the row out of the current filter evict it with an Undo (#9 filter-eviction).
  const { mutate: mutateRecord } = useUpdateRecord(wsId, type.key, { fields: type.fields, filters: activeFilters, match })
  const onCommit = useCallback((id: string, field: string, value: unknown) => {
    setEditingCell(null)
    mutateRecord({ id, field, value }, { onError: (err) => toast.error('Couldn’t save', { description: extractApiErrorMessage(err) }) })
  }, [mutateRecord])
  const edit = useMemo<EditHandle>(() => ({ editing: editingCell, onCommit, onExit: () => setEditingCell(null) }), [editingCell, onCommit])
  // Field columns + a trailing fixed-width "open detail" action column (the drawer reaches fields the
  // promoted list can't, so every layout offers it).
  const openColumn = useMemo<DataGridColumn<RecordListRow>>(() => ({
    id: '__open', header: '', width: 48,
    cell: (row) => (
      <TooltipHint label="Open record">
        <button type="button" aria-label="Open record"
          className="-mx-1 inline-flex rounded p-1 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          onClick={() => setOpenId(row.id)}>
          <PanelRight className="size-4" />
        </button>
      </TooltipHint>
    ),
  }), [setOpenId])
  // Leading provenance column — a cyan agent marker on rows whose last writer is an agent (empty otherwise).
  // 40px: the gridcell carries 24px of horizontal padding, so anything narrower clips the 14px icon
  // into a truncation ellipsis on every agent-written row.
  const provColumn = useMemo<DataGridColumn<RecordListRow>>(() => ({
    id: '__prov', header: '', width: 40,
    cell: (row) => <ProvenanceBadge actor={provenance?.get(row.id)?.actor} />,
  }), [provenance])
  // The record's identity field, rendered as an always-present leading column so the table shows WHAT each
  // row is even when no field is promoted (a Gmail-imported contact, a context-graph person). When the title
  // field is PROMOTED its value rides `values` → it's an inline-editable + sortable cell like any other, just
  // bolded as the row's headline (Airtable-style primary). When UN-promoted the identity rides `row.title`
  // alone (the server can't sort or accept an edit on it) → a read-only cell that opens the record on activate.
  const titleField = useMemo(() => pickTitleField(type.fields), [type.fields])
  const titlePromoted = !!(titleField && (titleField.sortable || titleField.filterable))
  const titleColumn = useMemo<DataGridColumn<RecordListRow> | null>(() => {
    if (!titleField) return null
    // Managed types pass no edit handle — cells render plain (no "press Enter to edit" affordance);
    // the grid's onCellActivate still opens the peek for any cell.
    if (titlePromoted) return fieldColumn(titleField, managed ? undefined : edit, { primary: true, onOpen: setOpenId })
    const tf = titleField
    return {
      id: tf.key,
      header: tf.label ?? tf.key,
      sortable: false,
      cell: (row) => {
        const v = rowTitle(row, tf)
        const text = v == null || v === '' ? '' : String(v)
        return (
          <button type="button" onClick={() => setOpenId(row.id)} title={text || 'Open record'}
            className="block min-w-0 max-w-full cursor-pointer truncate text-left font-medium text-foreground hover:underline">
            {text || <span className="font-normal text-muted-foreground">Untitled</span>}
          </button>
        )
      },
    }
  }, [titleField, titlePromoted, edit, setOpenId, managed])
  // Column visibility (§4) — the promoted fields (excluding the title, which is its own leading column),
  // narrowed (in order) to the effective visible set.
  const promotedFields = useMemo(() => type.fields.filter((f) => (f.sortable || f.filterable) && f.key !== titleField?.key), [type.fields, titleField])
  const visibleKeys = useMemo(() => {
    const allKeys = promotedFields.map((f) => f.key)
    if (visibleFields.length === 0) return allKeys                 // [] = all
    const present = visibleFields.filter((k) => allKeys.includes(k))
    return present.length ? present : allKeys                      // stale/empty set → fall back to all
  }, [visibleFields, promotedFields])
  // The visible promoted field defs (schema order), shared by the table columns AND the mobile card-list.
  const visibleFieldDefs = useMemo(() => {
    const byKey = new Map(promotedFields.map((f) => [f.key, f]))
    return visibleKeys.map((k) => byKey.get(k)).filter((f): f is FieldDef => !!f)
  }, [visibleKeys, promotedFields])
  const fieldColumns = useMemo(() => promotedColumns(visibleFieldDefs, managed ? undefined : edit), [visibleFieldDefs, edit, managed])
  // §3.2-3.4 — relation/rollup/formula columns (values from the row's server-batched `computed`). rollup +
  // formula are always read-only; an OUTGOING relation on an unmanaged type becomes an inline record-picker
  // (relationColumn), while incoming relations + managed types keep the read-only computedColumn renderer.
  const computedCols = useMemo(() => {
    const ctx = managed ? null : { wsId, typeKey: type.key }
    return type.fields
      .filter((f) => f.type === 'relation' || f.type === 'rollup' || f.type === 'formula')
      .map((f) => (ctx && f.type === 'relation' && f.relation?.direction !== 'in' ? relationColumn(f, ctx) : computedColumn(f)))
  }, [type.fields, managed, wsId, type.key])
  const columns = useMemo(
    () => [provColumn, ...(titleColumn ? [titleColumn] : []), ...fieldColumns, ...computedCols, openColumn],
    [provColumn, titleColumn, fieldColumns, computedCols, openColumn],
  )

  const toggleField = (key: string) => {
    const allKeys = promotedFields.map((f) => f.key)
    let next: string[]
    if (visibleKeys.includes(key)) {
      next = visibleKeys.filter((k) => k !== key)
      if (next.length === 0) return                                // never hide the last column
    } else {
      next = allKeys.filter((k) => visibleKeys.includes(k) || k === key) // re-add in schema order
    }
    const isAll = next.length === allKeys.length                   // normalize "everything visible" → []
    setVisibleFields(isAll ? [] : next)
    setActiveViewId(null)                                          // diverged from any saved view
  }

  // The single_selects a kanban can group by, and the effective group field — the saved/chosen one (if
  // still valid) else the first promoted single_select. Lanes AND the drag-write target both use it, so
  // dragging a card writes the field you're actually grouped by (not a stale auto-pick).
  const groupableFields = useMemo(() => type.fields.filter((f) => f.type === 'single_select' && (f.sortable || f.filterable)), [type.fields])
  const boardGroupField = useMemo(
    () => (groupFieldKey ? type.fields.find((f) => f.key === groupFieldKey && f.type === 'single_select') : undefined) ?? pickGroupField(type.fields),
    [groupFieldKey, type.fields],
  )
  const onBoardMove = useCallback((rowId: string, value: string | null) => {
    if (!boardGroupField) return
    if (managed) { toast.info('Read-only here', { description: 'This type is managed by a platform module — edit through its own surface.' }); return }
    onCommit(rowId, boardGroupField.key, value ?? undefined) // null lane (Uncategorized) → clear the field
  }, [boardGroupField, onCommit, managed])

  // The date/datetime fields a calendar can place on, and the effective one (saved/chosen if valid, else
  // the first promoted date field) — mirrors the kanban group-field selection above.
  const dateableFields = useMemo(() => type.fields.filter((f) => (f.type === 'date' || f.type === 'datetime') && (f.sortable || f.filterable)), [type.fields])
  const calDateField = useMemo(
    () => (dateFieldKey ? type.fields.find((f) => (f.type === 'date' || f.type === 'datetime') && f.key === dateFieldKey) : undefined) ?? pickDateField(type.fields),
    [dateFieldKey, type.fields],
  )

  // A saved view can reference a field since removed (sort/filter/group/date). Decode is tolerant, but we
  // surface the drift (E6/F7) rather than silently ignore it. (`fieldKeySet` is the live key set above.)
  const staleRefs = useMemo(() => {
    const out = new Set<string>()
    if (sort && !fieldKeySet.has(sort.field)) out.add(sort.field)
    for (const f of filters) if (!fieldKeySet.has(f.field)) out.add(f.field)
    if (groupFieldKey && !fieldKeySet.has(groupFieldKey)) out.add(groupFieldKey)
    if (dateFieldKey && !fieldKeySet.has(dateFieldKey)) out.add(dateFieldKey)
    return [...out]
  }, [sort, filters, groupFieldKey, dateFieldKey, fieldKeySet])

  const selectView = (v: SavedView | null) => {
    setActiveViewId(v?.id ?? null)
    const cfg = v ? decodeViewConfig(v.config) : null
    setSort(cfg ? cfg.sort ?? baseSort : baseSort)
    setFilters(cfg ? cfg.filters : [])
    setMatch(cfg ? cfg.match : 'all')
    setVisibleFields(cfg ? cfg.visibleFields : [])
    setGroupFieldKey(cfg ? cfg.groupField : null)
    setDateFieldKey(cfg ? cfg.dateField : null)
    setLayout(v?.kind ?? 'table')
  }
  const onLayoutChange = (kind: ViewKind) => { setLayout(kind); setActiveViewId(null) } // diverged from any saved view
  const onSortChange = (columnId: string) => { setSort((s) => nextSort(s, columnId)); setActiveViewId(null) }
  // The builder owns the whole {filters, match} shape; replacing both at once keeps it the single writer.
  const onFilters = (next: RecordFilter[], nextMatch: FilterMatch) => { setFilters(next); setMatch(nextMatch); setActiveViewId(null) }

  const isListLayout = layout !== 'form' // table/board/calendar/gallery all read the list rows
  // In fill mode the active layout owns the remaining height (the table virtualizes inside it, the
  // other layouts scroll inside it) — the toolbar stays put while only the data scrolls.
  const layoutBody = (node: ReactNode) => (fill ? <div className="min-h-0 flex-1 overflow-y-auto">{node}</div> : node)

  // ?rv=full — the record takes the surface's place entirely (Notion's "open as full page").
  if (openId && recordView === 'full') {
    return (
      <RecordFullView
        wsId={wsId} type={type} recordId={openId}
        onBack={() => setRecordParams(null)}
        onCollapse={() => setRecordParams(openId)}
      />
    )
  }

  return (
    <div
      className={cn(fill ? 'flex min-h-0 flex-1 flex-col gap-3' : 'space-y-3', scopePendingClass(list.isPlaceholderData))}
      aria-busy={list.isPlaceholderData}
    >
      {/* One toolbar row: views + layout on the left; search/filter/fields, import, the agent-autonomy
          disclosure and the save-view controls on the right. Wraps on narrow screens. */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2">
        <ViewTabs views={views} activeViewId={activeViewId} count={rows.length} hasMore={!!list.hasNextPage} onSelect={selectView} />
        <span className="hidden h-5 w-px bg-border sm:block" aria-hidden="true" />
        <LayoutSwitcher value={layout} onChange={onLayoutChange} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {isListLayout && (
            <SearchInput value={search} onValueChange={setSearch} placeholder={`Search ${(type.label ?? 'records').toLowerCase()}…`} className="w-40 sm:w-52" />
          )}
          {isListLayout && filterable.length > 0 && (
            <FilterBuilder fields={filterable} filters={filters} match={match} onChange={onFilters} />
          )}
          {layout === 'table' && promotedFields.length > 0 && (
            <FieldsControl fields={promotedFields} visibleKeys={visibleKeys} onToggle={toggleField} />
          )}
          {layout === 'kanban' && groupableFields.length > 0 && (
            <SimpleSelect
              aria-label="Group by"
              className="h-8 w-48"
              value={boardGroupField?.key ?? groupableFields[0].key}
              onValueChange={(k) => { setGroupFieldKey(k); setActiveViewId(null) }}
              options={groupableFields.map((f) => ({ value: f.key, label: `Group by ${f.label ?? f.key}` }))}
            />
          )}
          {layout === 'calendar' && dateableFields.length > 0 && (
            <SimpleSelect
              aria-label="Date field"
              className="h-8 w-48"
              value={calDateField?.key ?? dateableFields[0].key}
              onValueChange={(k) => { setDateFieldKey(k); setActiveViewId(null) }}
              options={dateableFields.map((f) => ({ value: f.key, label: `By ${f.label ?? f.key}` }))}
            />
          )}
          {managed ? (
            <TooltipHint label="This type is managed by a platform module — edit through its own surface.">
              <span className="inline-flex h-8 items-center rounded-md border border-border px-2 text-xs text-muted-foreground">
                Read-only
              </span>
            </TooltipHint>
          ) : (
            <Button size="sm" variant="outline" className="h-8" onClick={() => setImporting(true)}>
              <Icon icon={Upload} size="xs" className="mr-1" /> Import
            </Button>
          )}
          <RecordsGovernanceRail wsId={wsId} />
          <ViewActions
            wsId={wsId} objectType={type.key} layout={layout} views={views} activeViewId={activeViewId} sort={effectiveSort} filters={filters} match={match}
            visibleFields={visibleFields} groupField={groupFieldKey} dateField={dateFieldKey} saving={saving} setSaving={setSaving} onSelect={selectView}
          />
        </div>
      </div>
      {activeViewId && staleRefs.length > 0 && (
        <p className="shrink-0 text-code-xs text-warning-ink">
          This view references {staleRefs.length === 1 ? 'a field' : 'fields'} no longer in this type ({staleRefs.join(', ')}) — re-save it to drop {staleRefs.length === 1 ? 'it' : 'them'}.
        </p>
      )}

      {layout === 'table' && (
        !titleColumn && fieldColumns.length === 0 ? (
          <Card>
            <CardContent className="p-0">
              <EmptyState variant="bare" icon={Database} title="No columns to show"
                description="This type declares no fields, so the table has nothing to display." />
            </CardContent>
          </Card>
        ) : isNarrow ? (
          // R7 "narrow" — the wide virtualized grid would horizontal-scroll on mobile; render a tap-to-open
          // card-list instead (read-only; edits happen in the detail drawer).
          layoutBody(<RecordCardList rows={rows} fields={visibleFieldDefs} titleField={titleField} provenance={provenance} loading={list.isLoading} typeLabel={type.label} onOpen={setOpenId} />)
        ) : (
          // The DataGrid is its own bordered card surface — no Card wrapper (that nested two borders).
          <DataGrid
            ariaLabel={`${type.label} records`}
            columns={columns}
            rows={rows}
            resizable
            columnWidthStorageKey={`records-colw:${wsId}:${type.key}`}
            getRowId={(r) => r.id}
            sort={effectiveSort ? { columnId: effectiveSort.field, dir: effectiveSort.dir } : null}
            onSortChange={onSortChange}
            onCellActivate={(rowId, colId) => { if (managed || colId === '__open' || (colId === titleField?.key && !titlePromoted)) { if (colId !== '__prov') setOpenId(rowId) } else if (colId !== '__prov') setEditingCell({ rowId, colId }) }}
            loading={list.isLoading}
            height={fill ? 'fill' : 520}
            className={fill ? 'min-h-0 flex-1' : undefined}
            emptyState={<EmptyState variant="bare" icon={Database} title="No records yet" description={`Nothing in ${type.label} so far.`} />}
          />
        )
      )}
      {layout === 'kanban' && layoutBody(<BoardView rows={rows} fields={type.fields} onMove={onBoardMove} onOpen={setOpenId} provenance={provenance} groupFieldKey={boardGroupField?.key} />)}
      {layout === 'calendar' && layoutBody(<CalendarView rows={rows} fields={type.fields} onOpen={setOpenId} dateFieldKey={calDateField?.key} />)}
      {layout === 'gallery' && layoutBody(<GalleryView rows={rows} fields={type.fields} onOpen={setOpenId} provenance={provenance} />)}
      {layout === 'form' && layoutBody(
        managed ? (
          <Card><CardContent className="p-0">
            <EmptyState variant="bare" icon={Database} title="Managed type"
              description={`${type.label} records are created from their own surface, not this form.`} />
          </CardContent></Card>
        ) : <FormView wsId={wsId} type={type} />,
      )}

      {openId && (
        <RecordDetailDrawer
          wsId={wsId} type={type} recordId={openId}
          onClose={() => setOpenId(null)}
          onExpand={() => setRecordParams(openId, 'full')}
        />
      )}
      {importing && <CsvImportDialog wsId={wsId} type={type} onClose={() => setImporting(false)} />}

      {isListLayout && list.hasNextPage && (
        <div className="flex shrink-0 justify-center">
          <Button variant="outline" size="sm" onClick={() => list.fetchNextPage()} disabled={list.isFetchingNextPage}>
            {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      )}
    </div>
  )
}

// The saved-view pills — "All records" + each saved view, Notion-style, leading the toolbar row.
// `hasMore` marks a partially-loaded list: the count gets a "+" so it never claims to be the total.
function ViewTabs({ views, activeViewId, count, hasMore, onSelect }: {
  views: SavedView[]; activeViewId: string | null; count: number; hasMore: boolean; onSelect: (v: SavedView | null) => void
}) {
  const tab = (active: boolean) =>
    `rounded-full px-3 py-1 text-sm transition-colors ${active ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground hover:bg-muted/50'}`
  return (
    <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Saved views">
      <button type="button" role="tab" aria-selected={activeViewId === null} className={tab(activeViewId === null)} onClick={() => onSelect(null)}>
        All records{count ? <span className={activeViewId === null ? ' opacity-70' : ''}> · {count}{hasMore ? '+' : ''}</span> : ''}
      </button>
      {views.map((v) => (
        <button key={v.id} type="button" role="tab" aria-selected={v.id === activeViewId} className={tab(v.id === activeViewId)} onClick={() => onSelect(v)}>
          {decodeViewConfig(v.config).name || 'Untitled view'}
        </button>
      ))}
    </div>
  )
}

// The save/update/rename/delete cluster for the current view config — trails the toolbar row.
function ViewActions({
  wsId, objectType, layout, views, activeViewId, sort, filters, match, visibleFields, groupField, dateField, saving, setSaving, onSelect,
}: {
  wsId: string; objectType: string; layout: ViewKind; views: SavedView[]; activeViewId: string | null
  sort: ViewSort | null; filters: RecordFilter[]; match: FilterMatch; visibleFields: string[]; groupField: string | null; dateField: string | null; saving: boolean; setSaving: (v: boolean) => void
  onSelect: (v: SavedView | null) => void
}) {
  const create = useCreateView(wsId, objectType)
  const update = useUpdateView(wsId, objectType)
  const del = useDeleteView(wsId, objectType)
  const [name, setName] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')

  const activeView = views.find((v) => v.id === activeViewId) ?? null

  const saveNew = () => {
    const n = name.trim()
    if (!n) return
    // The saved view captures the current layout (record_view.kind) + sort + filters.
    create.mutate({ kind: layout, config: encodeViewConfig({ name: n, sort, filters, match, visibleFields, groupField, dateField }) }, {
      onSuccess: (v) => { setSaving(false); setName(''); onSelect(v); toast.success(`Saved view “${n}”`) },
      onError: (err) => toast.error('Couldn’t save the view', { description: extractApiErrorMessage(err) }),
    })
  }
  const updateActive = () => {
    if (!activeView) return
    const cfg = decodeViewConfig(activeView.config)
    update.mutate({ viewId: activeView.id, kind: layout, config: encodeViewConfig({ name: cfg.name, sort, filters, match, visibleFields, groupField, dateField }) }, {
      onSuccess: () => toast.success('View updated'),
      onError: (err) => toast.error('Couldn’t update the view', { description: extractApiErrorMessage(err) }),
    })
  }
  const removeActive = () => {
    if (!activeView) return
    del.mutate(activeView.id, {
      onSuccess: () => { onSelect(null); toast.success('View deleted') },
      onError: (err) => toast.error('Couldn’t delete the view', { description: extractApiErrorMessage(err) }),
    })
  }
  const renameActive = () => {
    if (!activeView) return
    const n = renameValue.trim()
    if (!n) return
    // Rename = update only the config's `name` (layout/sort/filters untouched).
    const cfg = decodeViewConfig(activeView.config)
    update.mutate({ viewId: activeView.id, config: encodeViewConfig({ ...cfg, name: n }) }, {
      onSuccess: () => { setRenaming(false); toast.success('View renamed') },
      onError: (err) => toast.error('Couldn’t rename the view', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <div className="flex items-center gap-1">
      {activeView && !renaming && (
        <>
          <Button size="xs" variant="ghost" onClick={updateActive} disabled={update.isPending} aria-label="Update this view with the current layout, sort & filters">
            <Icon icon={Check} size="xs" className="mr-1" /> Update
          </Button>
          <Button size="xs" variant="ghost" onClick={() => { setRenameValue(decodeViewConfig(activeView.config).name); setRenaming(true) }} aria-label="Rename this view">
            <Icon icon={Pencil} size="xs" />
          </Button>
          <Button size="xs" variant="ghost" onClick={removeActive} disabled={del.isPending} aria-label="Delete this view">
            <Icon icon={X} size="xs" />
          </Button>
        </>
      )}
      {activeView && renaming && (
        <div className="flex items-center gap-1">
          <Input autoFocus value={renameValue} onChange={(e) => setRenameValue(e.target.value)} className="h-7 w-36" aria-label="View name"
            onKeyDown={(e) => { if (e.key === 'Enter') renameActive(); if (e.key === 'Escape') { setRenaming(false) } }} />
          <Button size="xs" onClick={renameActive} disabled={!renameValue.trim() || update.isPending}>Rename</Button>
          <Button size="xs" variant="ghost" onClick={() => setRenaming(false)}>Cancel</Button>
        </div>
      )}
      {saving ? (
        <div className="flex items-center gap-1">
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="View name" className="h-7 w-36"
            onKeyDown={(e) => { if (e.key === 'Enter') saveNew(); if (e.key === 'Escape') { setSaving(false); setName('') } }} />
          <Button size="xs" onClick={saveNew} disabled={!name.trim() || create.isPending}>Save</Button>
          <Button size="xs" variant="ghost" onClick={() => { setSaving(false); setName('') }}>Cancel</Button>
        </div>
      ) : (
        <Button size="xs" variant="outline" className="h-8" onClick={() => setSaving(true)}>
          <Icon icon={Plus} size="xs" className="mr-1" /> Save view
        </Button>
      )}
    </div>
  )
}
