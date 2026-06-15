// next-UX records-plane B2 · U2 — the PURE view-shaping logic the non-table renderers share: grouping
// rows into board lanes, bucketing them onto calendar days, and the field heuristics that pick which
// promoted field drives each layout. React-free + Date-free so the shaping is gate-testable; the
// components (BoardView/CalendarView/GalleryView) are thin renders over these. All layouts consume the
// SAME list rows (promoted `values` only), so a layout can only group/place on a PROMOTED field.
//
// Promoted to src/shared: the Records browser AND the crew Board (features/board) both lane their cards
// through groupByField, so the grouping contract lives once. See ./types for the row/field shapes.
import type { FieldDef, RecordListRow } from './types'

export interface BoardLane {
  key: string
  label: string
  rows: RecordListRow[]
}

const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

/** The synthetic lane key for rows whose group value is empty/unknown. */
export const UNCATEGORIZED = '__uncategorized__'

/** Board lanes for a single_select group field: one lane per option in DECLARED order, plus a trailing
 *  "Uncategorized" lane (only when non-empty) for rows with no / off-enum value. Stable + exhaustive so
 *  an empty option still renders a (droppable) column. */
export function groupByField(rows: readonly RecordListRow[], field: FieldDef): BoardLane[] {
  const lanes: BoardLane[] = (field.options ?? []).map((o) => ({ key: o, label: cap(o), rows: [] }))
  const byKey = new Map(lanes.map((l) => [l.key, l]))
  const uncat: BoardLane = { key: UNCATEGORIZED, label: 'Uncategorized', rows: [] }
  for (const r of rows) {
    const v = r.values[field.key]
    const lane = (typeof v === 'string' && byKey.get(v)) || uncat
    lane.rows.push(r)
  }
  return uncat.rows.length ? [...lanes, uncat] : lanes
}

/** Calendar buckets: ISO day ('YYYY-MM-DD') → rows on that day. The field value is an ISO date or
 *  datetime string (promoted date/timestamptz), so the day is its first 10 chars — no Date, no TZ shift. */
export function bucketByDate(rows: readonly RecordListRow[], field: FieldDef): Map<string, RecordListRow[]> {
  const out = new Map<string, RecordListRow[]>()
  for (const r of rows) {
    const v = r.values[field.key]
    if (typeof v !== 'string' || v.length < 10) continue
    const day = v.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue
    const arr = out.get(day)
    if (arr) arr.push(r)
    else out.set(day, [r])
  }
  return out
}

/** The promoted single_select a board groups by (first wins); null = no groupable field → no board. */
export function pickGroupField(fields: readonly FieldDef[]): FieldDef | null {
  return fields.find((f) => f.type === 'single_select' && (f.sortable || f.filterable)) ?? null
}

/** The promoted date/datetime a calendar places on (first wins); null = no date field → no calendar. */
export function pickDateField(fields: readonly FieldDef[]): FieldDef | null {
  return fields.find((f) => (f.type === 'date' || f.type === 'datetime') && (f.sortable || f.filterable)) ?? null
}

/** The field that identifies a record to a human (card/gallery/table title): a `name`/`title`-keyed text
 *  field, else the first text field, else the first promoted field, else the first. Kept in lockstep with
 *  the backend `fieldSchema.pickTitleFieldKey` so the FE column and the backend `row.title` agree. */
export function pickTitleField(fields: readonly FieldDef[]): FieldDef | null {
  const isText = (f: FieldDef): boolean => f.type === 'text' || f.type === 'long_text'
  return fields.find((f) => isText(f) && /^(name|title)$/.test(f.key))
    ?? fields.find(isText)
    ?? fields.find((f) => f.sortable || f.filterable)
    ?? fields[0]
    ?? null
}

/** The display value for a row's title field: the backend-projected `row.title` (the identity field, always
 *  carried — even un-promoted), falling back to the promoted `values` entry when present. `undefined` when
 *  the type has no title field; callers render their own empty placeholder for a null/empty result. */
export function rowTitle(row: RecordListRow, titleField: FieldDef | null): unknown {
  if (!titleField) return undefined
  const promoted = row.values[titleField.key]
  return promoted ?? row.title
}

// ── Table columns ────────────────────────────────────────────────────────────────
/** A promoted table column: field key + display label + type (for the cell formatter). Shared by the
 *  suite modules' tables (CRM/Finance/Support) so column derivation is one rule, not three. */
export interface Column { key: string; label: string; type: FieldDef['type'] }

/** The table columns = the promoted fields (those the list `values` carries), in schema order. Label
 *  falls back to the key when a field omits it (records-plane fields may; suite schemas always set it). */
export function promotedColumns(fields: readonly FieldDef[]): Column[] {
  return fields
    .filter((f) => f.sortable || f.filterable)
    .map((f) => ({ key: f.key, label: f.label ?? f.key, type: f.type }))
}
