// react-query hooks for the generic records browser (B2). Object-type-agnostic wrappers over recordsApi.
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { recordsApi } from '../api/recordsApi'
import type { FieldDef, RecordActivityPage, RecordDetail, RecordEventPage, RecordPage, RecordProvenance, ViewKind } from '../api/types'
import type { ViewSort, RecordFilter, FilterMatch } from '../lib/viewConfig'
import { fieldTypeResolver, findRowInPages, removeRowFromPages, rowMatchesFilters, setCellInPages, variantsToEvict } from '../lib/recordsLive'
import { serializeByKey } from '../lib/serializeWrites'

// Freshness window for the multiplayer surfaces (#9 §Phase 1.3) — the records list/detail/events poll
// nothing, so another user's or an agent's write only lands on the NEXT fetch. A short staleTime + focus
// refetch turns "tab back in" into a quiet background reconcile, without fighting the optimistic cache
// (cancelQueries in onMutate + the success reconcile still own the in-flight edit).
const LIVE_STALE_MS = 15_000

// The list infinite-query key PREFIX for a type (react-query matches all sort/filter variants by prefix).
const listKeyOf = (wsId: string, objectType: string) => ['records-list', wsId, objectType] as const
const detailKeyOf = (wsId: string, objectType: string, id: string) => ['records-detail', wsId, objectType, id] as const
const eventsKeyOf = (wsId: string, objectType: string, id: string) => ['records-events', wsId, objectType, id] as const

/** Optimistically set one promoted cell across every cached list variant (all sort/filter pages). */
function setListCell(qc: QueryClient, listKey: readonly unknown[], id: string, field: string, value: unknown): void {
  qc.setQueriesData<InfiniteData<RecordPage>>({ queryKey: listKey }, (old) => (old ? setCellInPages(old, id, field, value) : old))
}

/** Paint one field's value into BOTH the list cells and the detail cache — the optimistic edit AND its
 *  surgical rollback are the same operation (write a value for `(id, field)` everywhere). The detail
 *  update is a functional no-op when the drawer was never opened (an undefined-returning updater doesn't
 *  create an entry). Surgical (one field, not a whole-cache snapshot) is what lets two concurrent edits on
 *  the same row coexist: if edit A fails, edit B's in-flight paint of a DIFFERENT field survives. */
function paintCell(qc: QueryClient, listKey: readonly unknown[], detailKey: readonly unknown[], id: string, field: string, value: unknown): void {
  setListCell(qc, listKey, id, field, value)
  qc.setQueryData<RecordDetail>(detailKey, (d) => (d ? { ...d, fields: { ...d.fields, [field]: value } } : d))
}

/** The field's CURRENT promoted value (detail first, else any list variant) — the rollback baseline. */
function readCellValue(qc: QueryClient, listKey: readonly unknown[], detailKey: readonly unknown[], id: string, field: string): unknown {
  const d = qc.getQueryData<RecordDetail>(detailKey)
  if (d && field in d.fields) return d.fields[field]
  for (const [, data] of qc.getQueriesData<InfiniteData<RecordPage>>({ queryKey: listKey })) {
    const row = data && findRowInPages(data, id)
    if (row && field in row.values) return row.values[field]
  }
  return undefined
}

// Every registered object_type in the workspace (+ counts) — drives the type picker.
export const useObjectTypes = (wsId: string) =>
  useQuery({
    queryKey: ['records-types', wsId] as const,
    queryFn: () => recordsApi.listObjectTypes(wsId),
    enabled: !!wsId,
  })

// null = this workspace hasn't registered the object type (a 404 → not-enabled signal).
export const useObjectType = (wsId: string, objectType: string) =>
  useQuery({
    queryKey: ['records-type', wsId, objectType] as const,
    queryFn: () => recordsApi.getObjectType(wsId, objectType),
    enabled: !!wsId && !!objectType,
  })

// Register/upsert an object_type (owner-gated, idempotent) — the suite modules' "Enable" call and the
// future admin type-builder. Invalidates the type + type-list queries so the surface re-resolves on enable.
export const useDefineObjectType = (wsId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (def: { key: string; label: string; fields: readonly unknown[] }) => recordsApi.defineObjectType(wsId, def),
    onSuccess: (_created, def) => {
      void qc.invalidateQueries({ queryKey: ['records-type', wsId, def.key] })
      void qc.invalidateQueries({ queryKey: ['records-types', wsId] })
    },
  })
}

// Cursor-paginated records, sorted on a promoted column (or insertion order when sort is null),
// optionally narrowed by promoted-column filters (combined per `match`) + a free-text `search`.
export const useRecordsList = (
  wsId: string, objectType: string, ready: boolean, sort: ViewSort | null,
  filters: RecordFilter[] = [], match: FilterMatch = 'all', search = '',
) =>
  useInfiniteQuery({
    queryKey: ['records-list', wsId, objectType, sort?.field ?? null, sort?.dir ?? null, JSON.stringify(filters), match, search] as const,
    queryFn: ({ pageParam }) =>
      recordsApi.listRecords(wsId, objectType, { cursor: pageParam, sort: sort?.field, dir: sort?.dir, filters, match, search }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!wsId && !!objectType && ready,
    // #9 §1.3 multiplayer freshness — reconcile another writer's change on tab-focus/remount.
    staleTime: LIVE_STALE_MS,
    refetchOnWindowFocus: true,
  })

export const useViews = (wsId: string, objectType: string, ready: boolean) =>
  useQuery({
    queryKey: ['records-views', wsId, objectType] as const,
    queryFn: () => recordsApi.listViews(wsId, objectType),
    enabled: !!wsId && !!objectType && ready,
  })

export const useCreateView = (wsId: string, objectType: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ kind, config }: { kind: ViewKind; config: Record<string, unknown> }) =>
      recordsApi.createView(wsId, objectType, kind, config),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['records-views', wsId, objectType] }),
  })
}

export const useUpdateView = (wsId: string, objectType: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ viewId, kind, config }: { viewId: string; kind?: ViewKind; config?: Record<string, unknown> }) =>
      recordsApi.updateView(wsId, objectType, viewId, { kind, config }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['records-views', wsId, objectType] }),
  })
}

export const useDeleteView = (wsId: string, objectType: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (viewId: string) => recordsApi.deleteView(wsId, objectType, viewId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['records-views', wsId, objectType] }),
  })
}

// ── record writes (U1 + #9 concurrency / filter-eviction) ─────────────────────────
// The ACTIVE view this mutation edits within. `fields` powers the eviction predicate's type lookup;
// `filters`/`match` (the live view) scope the "moved out of this view" toast to the view the user is
// actually looking at (omit them — e.g. the detail drawer — to evict background-cached variants silently).
export interface RecordLiveView {
  fields: readonly FieldDef[]
  filters?: readonly RecordFilter[]
  match?: FilterMatch
}

// Edit ONE promoted field. PATCH replaces the whole `fields` doc, so we read-merge-write
// (getRecord → spread → updateRecord) — sending only the edited key would wipe every other field. That
// read-merge-write is SERIALIZED per record (serializeByKey) so two concurrent edits to the same row
// can't lost-update each other. Optimistic: paint the cell immediately, reconcile to the server's
// canonical value on success (e.g. currency coercion), roll back SURGICALLY (this field only) on error so
// a sibling edit in flight survives. We deliberately do NOT reorder/refetch when the edited field is the
// active sort — re-sorting a row out from under the editor mid-edit is worse UX; the new order lands on
// the next natural refetch. When the edit pushes the row OUT of an active filter, we evict it optimistically
// (with an Undo) instead of leaving a stale non-matching row until that refetch.
export const useUpdateRecord = (wsId: string, objectType: string, view?: RecordLiveView) => {
  const qc = useQueryClient()
  const listKey = listKeyOf(wsId, objectType)
  return useMutation({
    mutationFn: ({ id, field, value }: { id: string; field: string; value: unknown }): Promise<RecordDetail> =>
      serializeByKey(`${wsId}:${objectType}:${id}`, async () => {
        const rec = await recordsApi.getRecord(wsId, objectType, id)
        return recordsApi.updateRecord(wsId, objectType, id, { ...rec.fields, [field]: value })
      }),
    onMutate: async ({ id, field, value }) => {
      const detailKey = detailKeyOf(wsId, objectType, id)
      await Promise.all([qc.cancelQueries({ queryKey: listKey }), qc.cancelQueries({ queryKey: detailKey })])
      const prevValue = readCellValue(qc, listKey, detailKey, id, field) // baseline for the surgical rollback
      paintCell(qc, listKey, detailKey, id, field, value)
      return { prevValue }
    },
    onError: (_err, { id, field }, ctx) => {
      if (ctx) paintCell(qc, listKey, detailKeyOf(wsId, objectType, id), id, field, ctx.prevValue) // repaint the old value
    },
    onSuccess: (rec, { id, field }) => {
      setListCell(qc, listKey, id, field, rec.fields[field] ?? null)         // reconcile the list cell
      qc.setQueryData(detailKeyOf(wsId, objectType, id), rec)                 // canonical full doc into the drawer
      void qc.invalidateQueries({ queryKey: eventsKeyOf(wsId, objectType, id) }) // the write emitted an 'updated' event
      if (view) applyFilterEviction(qc, listKey, id, field, rec.fields, view)
    },
  })
}

/** After a successful edit, drop the row from any cached list variant whose filters it no longer matches.
 *  The toast+Undo fires only when the row left the view the user is ACTIVELY in (view.filters); a
 *  background-cached variant is reconciled silently. Undo restores the pre-eviction snapshot (the row,
 *  carrying its new value, reappears until the next refetch confirms it's gone). */
function applyFilterEviction(
  qc: QueryClient, listKey: readonly unknown[], id: string, field: string,
  newValues: Record<string, unknown>, view: RecordLiveView,
): void {
  const fieldType = fieldTypeResolver(view.fields)
  const variants = qc.getQueriesData<InfiniteData<RecordPage>>({ queryKey: listKey })
  const evictKeys = variantsToEvict(variants, id, newValues, field, fieldType)
  if (evictKeys.length === 0) return

  const snapshots = evictKeys.map((k) => [k, qc.getQueryData<InfiniteData<RecordPage>>(k)] as const)
  for (const k of evictKeys) qc.setQueryData<InfiniteData<RecordPage>>(k, (d) => (d ? removeRowFromPages(d, id) : d))

  const leftActiveView =
    !!view.filters && view.filters.some((f) => f.field === field) &&
    !rowMatchesFilters(newValues, view.filters, view.match ?? 'all', fieldType)
  if (leftActiveView) {
    toast('Moved out of this view', {
      description: 'This record no longer matches the active filter.',
      action: { label: 'Undo', onClick: () => { for (const [k, snap] of snapshots) if (snap) qc.setQueryData(k, snap) } },
    })
  }
}

// ── record detail + activity (U4) ────────────────────────────────────────────────
export const useRecord = (wsId: string, objectType: string, recordId: string | null) =>
  useQuery({
    queryKey: detailKeyOf(wsId, objectType, recordId ?? ''),
    queryFn: () => recordsApi.getRecord(wsId, objectType, recordId as string),
    enabled: !!wsId && !!objectType && !!recordId,
    // #9 §1.3 — a focus refetch reconciles another writer's change into the open drawer. Safe mid-edit:
    // an open CellEditor holds its own local string and re-reads fresh (getRecord) on commit, so a
    // background detail update never clobbers what's being typed.
    staleTime: LIVE_STALE_MS,
    refetchOnWindowFocus: true,
  })

export const useRecordEvents = (wsId: string, objectType: string, recordId: string | null) =>
  useInfiniteQuery({
    queryKey: eventsKeyOf(wsId, objectType, recordId ?? ''),
    queryFn: ({ pageParam }: { pageParam: string | null }) => recordsApi.listEvents(wsId, objectType, recordId as string, { cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: RecordEventPage) => last.nextCursor,
    enabled: !!wsId && !!objectType && !!recordId,
    staleTime: LIVE_STALE_MS,        // #9 §1.3 — keep the drawer timeline current as others write
    refetchOnWindowFocus: true,
  })

// Last-writer provenance for the loaded rows → a Map<recordId, RecordProvenance> for O(1) cell lookup.
// One batched query keyed on the id set (grows as you scroll; react-query dedups). §7.4 marker source.
export const useRecordProvenance = (wsId: string, objectType: string, ids: string[]) =>
  useQuery({
    queryKey: ['records-provenance', wsId, objectType, [...ids].sort().join(',')] as const,
    queryFn: () => recordsApi.listProvenance(wsId, objectType, ids),
    enabled: !!wsId && !!objectType && ids.length > 0,
    select: (rows: RecordProvenance[]) => new Map(rows.map((p) => [p.recordId, p])),
  })

export const useAddComment = (wsId: string, objectType: string, recordId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: string) => recordsApi.addComment(wsId, objectType, recordId, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: eventsKeyOf(wsId, objectType, recordId) }),
  })
}

// Revoke (undo) a recorded edit — the timeline's Revoke affordance. The server does a compensating write
// (restoring fields unchanged since), so on success we refresh the timeline + the record's list/detail/
// provenance so the reverted values + the new 'updated' event show.
export const useRevokeRecordEvent = (wsId: string, objectType: string, recordId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (eventId: string) => recordsApi.revokeEvent(wsId, objectType, recordId, eventId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: eventsKeyOf(wsId, objectType, recordId) })
      void qc.invalidateQueries({ queryKey: detailKeyOf(wsId, objectType, recordId) })
      void qc.invalidateQueries({ queryKey: listKeyOf(wsId, objectType) })
      void qc.invalidateQueries({ queryKey: ['records-provenance', wsId, objectType] })
      void qc.invalidateQueries({ queryKey: ['records-activity', wsId] }) // the revert is a new write → refresh the feed
    },
  })
}

// Workspace-wide recent agent activity (R4 review feed) — newest-first, keyset-paginated. Default lens =
// agents only; pass 'all' to include human writes. Enabled lazily (the rail mounts it only when expanded).
export const useRecordActivity = (wsId: string, actor: 'agent' | 'all' = 'agent') =>
  useInfiniteQuery({
    queryKey: ['records-activity', wsId, actor] as const,
    queryFn: ({ pageParam }: { pageParam: string | null }) => recordsApi.listActivity(wsId, { actor, cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: RecordActivityPage) => last.nextCursor,
    enabled: !!wsId,
  })

// ── relations (§6 record_link) ──────────────────────────────────────────────────
const linksKeyOf = (wsId: string, objectType: string, id: string) => ['records-links', wsId, objectType, id] as const

export const useRecordLinks = (wsId: string, objectType: string, recordId: string | null) =>
  useQuery({
    queryKey: linksKeyOf(wsId, objectType, recordId ?? ''),
    queryFn: () => recordsApi.listLinks(wsId, objectType, recordId as string),
    enabled: !!wsId && !!objectType && !!recordId,
  })

// A link/unlink changes this record's relation EDGES — which feed not just the Links tab but every
// COMPUTED value derived from them: relation columns (the linked-record chips) AND rollups through that
// relation (e.g. a contact's `pipeline_value` summing its deals). An edge also has TWO sides: linking a
// deal→contact changes the deal's `contact` AND the contact's `deals`/`pipeline_value`. So invalidate the
// workspace-wide list + detail PREFIXES (react-query prefix-matches and only refetches mounted queries),
// which refreshes both record types' computed/rollup cells — not just the links query of this one record.
const invalidateRelationDerived = (qc: QueryClient, wsId: string, objectType: string, recordId: string) => {
  void qc.invalidateQueries({ queryKey: linksKeyOf(wsId, objectType, recordId) })
  void qc.invalidateQueries({ queryKey: ['records-detail', wsId] }) // both sides' open drawers
  void qc.invalidateQueries({ queryKey: ['records-list', wsId] })   // both sides' grids (relation chips + rollups)
}

export const useLinkRecord = (wsId: string, objectType: string, recordId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ relationKind, toRecordId }: { relationKind: string; toRecordId: string }) => recordsApi.linkRecord(wsId, objectType, recordId, relationKind, toRecordId),
    onSuccess: () => invalidateRelationDerived(qc, wsId, objectType, recordId),
  })
}

export const useUnlinkRecord = (wsId: string, objectType: string, recordId: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ relationKind, toRecordId }: { relationKind: string; toRecordId: string }) => recordsApi.unlinkRecord(wsId, objectType, recordId, relationKind, toRecordId),
    onSuccess: () => invalidateRelationDerived(qc, wsId, objectType, recordId),
  })
}

export const useCreateRecord = (wsId: string, objectType: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (fields: Record<string, unknown>) => recordsApi.createRecord(wsId, objectType, fields),
    onSuccess: () => qc.invalidateQueries({ queryKey: listKeyOf(wsId, objectType) }),
  })
}

// Bulk create / CSV import — one call (chunked in recordsApi). Refreshes the list + the activity feed.
export const useBulkCreateRecords = (wsId: string, objectType: string) => {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (rows: Record<string, unknown>[]) => recordsApi.bulkCreate(wsId, objectType, rows),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: listKeyOf(wsId, objectType) })
      void qc.invalidateQueries({ queryKey: ['records-activity', wsId] })
    },
  })
}
