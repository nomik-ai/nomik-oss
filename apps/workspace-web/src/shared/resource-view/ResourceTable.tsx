// resource-view kit — the ONE consistent table every resource surface renders. A thin, opinionated wrapper
// over @nomik/ui's virtualized DataGrid that wires the kit's inline editing, a bolded primary "Open" column,
// row→detail activation, controlled sorting, and drag-to-resize columns. A feature passes its rows + a
// ResourceSchema and gets an Airtable/Notion-grade grid — no bespoke <table> per feature.
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { DataGrid, type DataGridSortDir } from '@nomik/ui'
import { buildColumns } from './columns'
import { isInlineEditable } from './coerce'
import { readField, type EditController, type ResourceField, type ResourceSchema } from './types'

export interface ResourceTableProps<T> {
  schema: ResourceSchema<T>
  rows: T[]
  /** Accessible grid name (REQUIRED — role="grid" with no name is invisible to AT). */
  ariaLabel: string
  /** The subset (and order) of columns. Default: every schema field. */
  columns?: ResourceField[]
  /** The identity column key — bolded, carries the hover "Open" chip. Falls back to no primary styling. */
  primaryKey?: string
  /** Row → open its detail panel. Also makes the primary column's Open chip live. */
  onOpen?: (id: string) => void
  /** When given, cells are inline-editable; the feature owns the write (optimistic mutation + API). Omit for
   *  a read-only grid. Called with (id, fieldKey, nextValue). */
  onEditField?: (id: string, fieldKey: string, value: unknown) => void
  /** Gate which fields are editable (e.g. a managed/read-only principal). */
  canEdit?: (field: ResourceField) => boolean
  /** Controlled sort (the feature sorts its data / re-queries). */
  sort?: { columnId: string; dir: DataGridSortDir } | null
  onSortChange?: (columnId: string) => void
  /** Row → ISO-4217 currency for `currency` cells (finance is multi-currency). */
  currencyOf?: (item: T) => string | undefined
  loading?: boolean
  emptyState?: ReactNode
  height?: number | string
  /** Persist drag-resized column widths under this key (e.g. per workspace + resource type). */
  columnWidthStorageKey?: string
  className?: string
}

export function ResourceTable<T>({
  schema, rows, ariaLabel, columns, primaryKey, onOpen, onEditField, canEdit,
  sort = null, onSortChange, currencyOf, loading, emptyState, height = 'fill',
  columnWidthStorageKey, className,
}: ResourceTableProps<T>) {
  const [editing, setEditing] = useState<{ rowId: string; fieldKey: string } | null>(null)

  // The edit channel the cells read. commit clears `editing` after handing the write to the feature; cancel
  // just closes. A checkbox toggles on activate via the cell's effect, which also routes through commit.
  const edit: EditController | undefined = useMemo(() => (
    onEditField
      ? {
          editing,
          begin: (rowId: string, fieldKey: string) => setEditing({ rowId, fieldKey }),
          commit: (rowId: string, fieldKey: string, value: unknown) => { setEditing(null); onEditField(rowId, fieldKey, value) },
          cancel: () => setEditing(null),
          canEdit,
        }
      : undefined
  ), [editing, onEditField, canEdit])

  const cols = buildColumns(schema, { fields: columns, edit, primaryKey, onOpen, currencyOf })

  // Cell activation (Enter/F2/double-click):
  //  • editable, inline-editable typed cell → open its inline editor (or toggle a checkbox in place);
  //  • any other cell (read-only grid, or a non-editable / computed-typed column) → open the item's detail.
  const onCellActivate = useCallback((rowId: string, columnId: string) => {
    const field = (columns ?? schema.fields).find((f) => f.key === columnId)
    if (!field) return
    const cellEditable = !!edit && isInlineEditable(field.type) && (!canEdit || canEdit(field))
    if (!cellEditable) { onOpen?.(rowId); return } // computed/read-only cell → fall through to the detail peek
    if (field.type === 'checkbox') {
      // A checkbox has no editor — activate just toggles, committed directly (no transient editing state,
      // so StrictMode's effect double-invoke can't double-write).
      const item = rows.find((r) => schema.getId(r) === rowId)
      if (item) edit!.commit(rowId, field.key, !(readField(schema, item, field) === true))
      return
    }
    edit!.begin(rowId, columnId)
  }, [edit, columns, schema, rows, canEdit, onOpen])

  return (
    <DataGrid<T>
      columns={cols}
      rows={rows}
      getRowId={schema.getId}
      ariaLabel={ariaLabel}
      sort={sort}
      onSortChange={onSortChange}
      onCellActivate={edit || onOpen ? onCellActivate : undefined}
      loading={loading}
      emptyState={emptyState}
      height={height}
      resizable
      columnWidthStorageKey={columnWidthStorageKey}
      className={className}
    />
  )
}
