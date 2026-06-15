// next-UX records-plane B2 · U1 — the field-type CELL REGISTRY: maps a records SemanticFieldType + value
// to its read renderer for the @nomik/ui DataGrid, and turns a field schema into DataGridColumn[]. The
// pure text formatting lives in fieldFormat.ts (gated there); this is the thin React presentation layer —
// badges for selects, a check glyph for booleans, links for url/email, stars for ratings — built on
// @nomik/ui primitives so it inherits the design system. Records-DOMAIN concern → it lives in
// features/records (not @nomik/ui, which stays domain-agnostic).
import { useEffect, type ReactNode } from 'react'
import { Badge, cn, TooltipHint, type DataGridColumn } from '@nomik/ui'
import { Check, PanelRight } from 'lucide-react'
import {
  EMPTY,
  formatFieldValue,
  rowCurrency,
  isNumericType,
  isSafeHref,
  type FieldDef,
  type RecordListRow,
  type SemanticFieldType,
} from '@/shared/records-view/fieldFormat'
import { CellEditor } from './fieldEditor'
import { isInlineEditable } from './fieldEdit'

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === ''
const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)
const dash = () => <span className="text-muted-foreground">{EMPTY}</span>

/** Render one record value at a given field type as a DataGrid cell node. `options.currency` formats a
 *  money value in the row's own currency (passed by the column builders, which can see the row). */
export function renderFieldCell(value: unknown, type: SemanticFieldType, options?: { rateMax?: number; currency?: string }): ReactNode {
  switch (type) {
    case 'checkbox':
      return value === true ? <Check className="size-4 text-positive-ink" aria-label="Yes" /> : dash()
    case 'single_select':
      return isEmpty(value) ? dash() : <Badge variant="secondary">{cap(String(value))}</Badge>
    case 'multi_select': {
      const arr = Array.isArray(value) ? value : isEmpty(value) ? [] : [value]
      if (arr.length === 0) return dash()
      // Cap visible chips so a many-tag value can't grow the row (E1/F6); the overflow collapses to a
      // "+N" badge whose title lists the rest (no popover dep — a hover affordance is enough here).
      const CAP = 3
      const shown = arr.slice(0, CAP)
      const rest = arr.slice(CAP)
      return (
        <span className="flex flex-wrap items-center gap-1">
          {shown.map((v, i) => (
            <Badge key={`${String(v)}-${i}`} variant="secondary">{cap(String(v))}</Badge>
          ))}
          {rest.length > 0 && (
            <Badge variant="outline" title={rest.map((v) => cap(String(v))).join(', ')}>+{rest.length}</Badge>
          )}
        </span>
      )
    }
    case 'url': {
      if (isEmpty(value)) return dash()
      const href = String(value)
      // Untrusted (agent/email-sweep-authored) value: only a value with an allowlisted scheme becomes
      // a clickable link — otherwise render it as inert text so `javascript:`/`data:` can't execute.
      return isSafeHref(href) ? (
        <a href={href} target="_blank" rel="noreferrer" className="text-signature underline-offset-2 hover:underline">
          {href}
        </a>
      ) : (
        <span className="text-foreground">{href}</span>
      )
    }
    case 'email':
      return isEmpty(value) ? dash() : (
        <a href={`mailto:${String(value)}`} className="text-signature underline-offset-2 hover:underline">{String(value)}</a>
      )
    case 'rating': {
      if (isEmpty(value)) return dash()
      const n = Math.max(0, Math.round(Number(value)))
      if (!Number.isFinite(n)) return dash()
      const max = options?.rateMax ?? 5
      return <span aria-label={`${n} of ${max}`} className="text-warning-ink">{'★'.repeat(Math.min(n, max))}{'☆'.repeat(Math.max(0, max - n))}</span>
    }
    default: {
      const text = formatFieldValue(value, type, { currency: options?.currency })
      if (text === EMPTY) return dash()
      // long_text can be arbitrarily long → truncate in-cell with the full value on hover (E1/F6); other
      // text types render as-is, numbers right-aligned + tabular.
      const cls = isNumericType(type) ? 'tabular-nums' : type === 'long_text' ? 'block max-w-[32ch] truncate' : undefined
      return <span className={cls} title={type === 'long_text' ? text : undefined}>{text}</span>
    }
  }
}

// ── U1 inline editing ─────────────────────────────────────────────────────────
// `EditHandle` is the controlled edit channel a column carries when the grid is editable. `editing`
// is the single source of truth (which cell, if any, is open) — set by the DataGrid's `onCellActivate`
// at the table level, so opening is driven by the grid's keyboard/double-click activation, not per-cell
// listeners (which can't see Enter — the focusable element is the gridcell, the cell's parent).
export interface EditHandle {
  editing: { rowId: string; colId: string } | null
  onCommit: (id: string, field: string, value: unknown) => void
  onExit: () => void
}

function EditableCell({ field, row, edit, primary, onOpen }: {
  field: FieldDef; row: RecordListRow; edit: EditHandle; primary?: boolean; onOpen?: (id: string) => void
}) {
  const value = row.values[field.key]
  const isEditing = edit.editing?.rowId === row.id && edit.editing?.colId === field.key
  const isCheckbox = field.type === 'checkbox'

  // A checkbox has no editor — "activating" it (keyboard Enter → editing flips true) just toggles.
  // Mouse uses the button's own onClick below. Effect keyed only on isEditing → fires once per open.
  useEffect(() => {
    if (isEditing && isCheckbox) edit.onCommit(row.id, field.key, !(value === true))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toggle exactly on the activate edge
  }, [isEditing])

  if (isCheckbox) {
    return (
      <button type="button" aria-label={`Toggle ${field.label ?? field.key}`} aria-pressed={value === true}
        className="-mx-1 inline-flex rounded px-1 hover:bg-muted/50"
        onClick={() => edit.onCommit(row.id, field.key, !(value === true))}>
        {renderFieldCell(value, 'checkbox')}
      </button>
    )
  }
  if (isEditing) {
    return (
      <CellEditor field={field} value={value}
        onCommit={(v) => edit.onCommit(row.id, field.key, v)} onCancel={edit.onExit} />
    )
  }
  // The primary (title) cell carries a hover "Open" chip (Notion-style) — the cell stays
  // inline-edit-first (double-click/Enter), the chip is the obvious single-click way in.
  if (primary && onOpen) {
    return (
      <span className="group/title flex min-w-0 items-center gap-1.5">
        <TooltipHint label="Double-click or press Enter to edit">
          <span className="min-w-0 cursor-text truncate rounded font-medium text-foreground hover:bg-muted/30">
            {renderFieldCell(value, field.type)}
          </span>
        </TooltipHint>
        <button
          type="button" aria-label="Open record" title="Open record"
          onClick={(e) => { e.stopPropagation(); onOpen(row.id) }}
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
      {renderFieldCell(value, field.type, { currency: rowCurrency(row.values) })}
    </span>
  )
}

/** One field → its DataGrid column (id, header, alignment, sortability, the typed cell renderer).
 *  Pass `edit` to make the cell inline-editable; omit it for a read-only column (U0). `primary` bolds the
 *  cell — used for the record's identity/title column so it reads as the row's headline (Airtable-style);
 *  with `onOpen` it also carries the hover "Open" chip (Notion-style) into the record detail. */
export function fieldColumn(field: FieldDef, edit?: EditHandle, opts?: { primary?: boolean; onOpen?: (id: string) => void }): DataGridColumn<RecordListRow> {
  return {
    id: field.key,
    header: field.label ?? field.key,
    sortable: field.sortable,
    align: isNumericType(field.type) ? 'right' : undefined,
    // §3.8 — a filterable multi_select reaches the grid; with an edit handle it opens the U2 chip popover.
    // relation/rollup/formula have no cell editor (isInlineEditable) → those render read-only here.
    cell: edit && isInlineEditable(field.type)
      ? (row) => <EditableCell field={field} row={row} edit={edit} primary={opts?.primary} onOpen={opts?.onOpen} />
      : (row) => <span className={cn(opts?.primary && 'font-medium text-foreground')}>{renderFieldCell(row.values[field.key], field.type, { currency: rowCurrency(row.values) })}</span>,
  }
}

/** The promoted columns, in schema order — only fields the list path actually carries in `values`
 *  (sortable|filterable are promoted to generated columns; the rest live in the record detail). Pass
 *  `edit` to make every column inline-editable. */
export function promotedColumns(fields: readonly FieldDef[], edit?: EditHandle): DataGridColumn<RecordListRow>[] {
  return fields.filter((f) => f.sortable || f.filterable).map((f) => fieldColumn(f, edit))
}

/** §3.2-3.4 — a COMPUTED field (relation/rollup/formula) as a read-only DataGrid column, reading from the
 *  row's `computed` block (resolved batched server-side). relation → linked-record titles; rollup/formula →
 *  the value formatted through the `display` hint (e.g. a currency rollup → "$48,000.00"). Not sortable
 *  (the value isn't a keyset column). The detail drawer remains the place to EDIT the underlying links. */
export function computedColumn(field: FieldDef): DataGridColumn<RecordListRow> {
  const fmtType = field.display ?? (field.type === 'rollup' || field.type === 'formula' ? 'number' : 'text')
  return {
    id: field.key,
    header: field.label ?? field.key,
    sortable: false,
    align: field.display && isNumericType(field.display) ? 'right' : undefined,
    cell: (row) => {
      const v = row.computed?.[field.key]
      if (field.type === 'relation') {
        const links = Array.isArray(v) ? (v as { id: string; title: string | null }[]) : []
        if (links.length === 0) return <span className="text-muted-foreground">{EMPTY}</span>
        return (
          <span className="flex flex-wrap gap-1">
            {links.slice(0, 3).map((l) => (
              <span key={l.id} className="inline-flex max-w-[10rem] items-center rounded bg-secondary px-1.5 py-0.5 text-code-xs text-secondary-foreground">
                <span className="truncate">{l.title || l.id.slice(0, 8)}</span>
              </span>
            ))}
            {/* The server caps the list preview at 5 chips, so a `+N` number would understate a record
                with more — show a count-less "…" (the detail drawer has the full set). */}
            {links.length > 3 && (links.length >= 5 ? <span className="text-code-xs text-muted-foreground">…</span> : <span className="text-code-xs text-muted-foreground">+{links.length - 3}</span>)}
          </span>
        )
      }
      if (v == null) return <span className="text-muted-foreground">{EMPTY}</span>
      return <span className={cn('text-sm', isNumericType(fmtType) && 'tabular-nums')}>{formatFieldValue(v, fmtType, { currency: rowCurrency(row.values) })}</span>
    },
  }
}
// (The schema-order computed-column builder lives in RecordsSurface now — it interleaves the read-only
//  computedColumn with the editable relationColumn per field, which a pure fieldCell helper can't decide.)
