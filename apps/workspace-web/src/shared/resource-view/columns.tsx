// resource-view kit — turn a ResourceSchema's fields into @nomik/ui DataGridColumn[], with inline editing.
// One editable cell shell both the table and (indirectly) the detail panel share, so a feature describes its
// fields once and gets a consistent, Notion-grade grid: read cells, click/Enter/double-click to edit, a
// bolded primary column that carries the hover "Open" chip into the detail panel.
import { cn, TooltipHint, type DataGridColumn } from '@nomik/ui'
import { PanelRight } from 'lucide-react'
import { isNumericType } from '@/shared/records-view/fieldFormat'
import { FieldEditor } from './FieldEditor'
import { renderFieldValue } from './FieldValue'
import { isInlineEditable } from './coerce'
import { readField, type EditController, type ResourceField, type ResourceSchema } from './types'

function EditableCell<T>({ schema, field, item, edit, primary, onOpen, currency }: {
  schema: ResourceSchema<T>; field: ResourceField; item: T; edit: EditController
  primary?: boolean; onOpen?: (id: string) => void; currency?: string
}) {
  const id = schema.getId(item)
  const value = readField(schema, item, field)
  const isEditing = edit.editing?.rowId === id && edit.editing?.fieldKey === field.key

  // A checkbox has no editor — clicking the glyph toggles directly (keyboard activation is handled in
  // ResourceTable.onCellActivate, which commits the toggle without entering an editing state).
  if (field.type === 'checkbox') {
    return (
      <button type="button" aria-label={`Toggle ${field.label ?? field.key}`} aria-pressed={value === true}
        className="-mx-1 inline-flex rounded px-1 hover:bg-muted/50"
        onClick={() => edit.commit(id, field.key, !(value === true))}>
        {renderFieldValue(value, field, { currency })}
      </button>
    )
  }
  if (isEditing) {
    return <FieldEditor field={field} value={value} onCommit={(v) => edit.commit(id, field.key, v)} onCancel={edit.cancel} />
  }
  if (primary && onOpen) {
    return (
      <span className="group/title flex min-w-0 items-center gap-1.5">
        <TooltipHint label="Double-click or press Enter to edit">
          <span className="min-w-0 cursor-text truncate rounded font-medium text-foreground hover:bg-muted/30">
            {renderFieldValue(value, field, { currency })}
          </span>
        </TooltipHint>
        <button
          type="button" aria-label="Open" title="Open"
          onClick={(e) => { e.stopPropagation(); onOpen(id) }}
          onDoubleClick={(e) => e.stopPropagation()}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded border border-border bg-card px-1.5 py-0.5 text-code-xs text-muted-foreground opacity-0 shadow-sm transition-opacity focus-visible:opacity-100 group-hover/title:opacity-100 hover:text-foreground pointer-coarse:opacity-100"
        >
          <PanelRight className="size-3" aria-hidden /> Open
        </button>
      </span>
    )
  }
  return (
    <span className={cn('block min-w-0 cursor-text truncate rounded hover:bg-muted/30', primary && 'font-medium text-foreground')}
      title="Double-click or press Enter to edit">
      {renderFieldValue(value, field, { currency })}
    </span>
  )
}

export interface BuildColumnsOpts<T> {
  /** The subset (and order) of fields to show as columns. Default: every schema field. */
  fields?: ResourceField[]
  /** When given, editable cells open an inline editor; omit for a read-only grid. */
  edit?: EditController
  /** The identity column key — bolded, and (with `onOpen`) carries the hover "Open" chip. */
  primaryKey?: string
  /** Row → detail. Wired onto the primary column's Open chip (and the row is clickable in <ResourceTable>). */
  onOpen?: (id: string) => void
  /** Row → its ISO-4217 currency for `currency`-typed cells (finance is multi-currency). */
  currencyOf?: (item: T) => string | undefined
}

/** Build the DataGrid columns for a resource. A computed/non-editable type renders read-only even with an
 *  edit controller present (isInlineEditable). */
export function buildColumns<T>(schema: ResourceSchema<T>, opts: BuildColumnsOpts<T> = {}): DataGridColumn<T>[] {
  const fields = opts.fields ?? schema.fields
  const { edit, onOpen, primaryKey, currencyOf } = opts
  return fields.map((field): DataGridColumn<T> => {
    const primary = field.key === primaryKey
    const editable = !!edit && isInlineEditable(field.type) && (edit.canEdit ? edit.canEdit(field) : true)
    return {
      id: field.key,
      header: field.label ?? field.key,
      sortable: field.sortable,
      align: isNumericType(field.type) ? 'right' : undefined,
      cell: editable
        ? (item) => <EditableCell schema={schema} field={field} item={item} edit={edit} primary={primary} onOpen={onOpen} currency={currencyOf?.(item)} />
        : (item) => primary && onOpen
          ? <EditableCellReadonlyPrimary schema={schema} field={field} item={item} onOpen={onOpen} currency={currencyOf?.(item)} />
          : <span className={cn(primary && 'font-medium text-foreground')}>{renderFieldValue(readField(schema, item, field), field, { currency: currencyOf?.(item) })}</span>,
    }
  })
}

// A read-only primary column still carries the Open chip — the headline is the obvious way into the detail.
function EditableCellReadonlyPrimary<T>({ schema, field, item, onOpen, currency }: {
  schema: ResourceSchema<T>; field: ResourceField; item: T; onOpen: (id: string) => void; currency?: string
}) {
  const id = schema.getId(item)
  return (
    <span className="group/title flex min-w-0 items-center gap-1.5">
      <span className="min-w-0 truncate font-medium text-foreground">{renderFieldValue(readField(schema, item, field), field, { currency })}</span>
      <button
        type="button" aria-label="Open" title="Open"
        onClick={(e) => { e.stopPropagation(); onOpen(id) }}
        className="ml-auto inline-flex shrink-0 items-center gap-1 rounded border border-border bg-card px-1.5 py-0.5 text-code-xs text-muted-foreground opacity-0 shadow-sm transition-opacity focus-visible:opacity-100 group-hover/title:opacity-100 hover:text-foreground pointer-coarse:opacity-100"
      >
        <PanelRight className="size-3" aria-hidden /> Open
      </button>
    </span>
  )
}
