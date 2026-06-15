// resource-view kit — the contract a feature implements to get a consistent, Notion-grade table + detail
// panel for ANY resource (a call, a phone number, an invoice, a member, an agent…). The kit reuses the
// records field model (FieldDef/SemanticFieldType from shared/records-view) so every surface in the app
// renders the SAME typed row model and the SAME inline editors — the records browser is the reference, this
// is how everything else reaches parity without re-implementing it.
import type { FieldDef, SemanticFieldType } from '@/shared/records-view/types'

export type { FieldDef, SemanticFieldType }

/** Badge variants a select option can carry (so a status reads as colour + label, not a uniform chip). */
export type FieldTone = 'default' | 'secondary' | 'outline' | 'destructive' | 'success' | 'warning'

/** A field in the kit. Reuses records' FieldDef shape (key/type/label/options/required/min/max/…) and adds
 *  a display-only `tones` map: a single/multi-select value → its badge variant, so e.g. an "active" status
 *  renders green and "failed" red instead of a uniform secondary chip. The generic kit ignores the
 *  records-only computed types (relation/rollup/formula) — a plain resource has no link graph. */
export type ResourceField = FieldDef & {
  /** option value → badge tone (single_select / multi_select). Absent options fall back to 'secondary'. */
  tones?: Record<string, FieldTone>
}

/** A section in the detail panel — a labelled group of fields (e.g. "Identity", "Routing", "Metadata"). */
export interface ResourceSection {
  title?: string
  /** Field keys in this section, in display order. */
  fields: string[]
  /** Collapse this section by default (long/secondary groups). */
  collapsed?: boolean
}

/** Describes one resource type to the kit. `T` is the feature's own row/detail DTO. */
export interface ResourceSchema<T> {
  /** Stable id for an item. */
  getId: (item: T) => string
  /** The item's headline (identity) — the primary column + the detail-panel title. */
  getTitle: (item: T) => string
  /** Pull a field's raw value off the item DTO. Default: `(item as Record<string, unknown>)[field.key]`. */
  getValue?: (item: T, field: ResourceField) => unknown
  /** Every field, in canonical order (drives the detail panel; the table picks a subset). */
  fields: ResourceField[]
  /** Optional grouping for the detail panel. When omitted, all fields render in one flat list. */
  sections?: ResourceSection[]
}

/** Read a field value off an item via the schema (honoring a custom `getValue`). */
export function readField<T>(schema: ResourceSchema<T>, item: T, field: ResourceField): unknown {
  if (schema.getValue) return schema.getValue(item, field)
  return (item as Record<string, unknown>)[field.key]
}

/** The controlled edit channel a table/panel carries when a resource is editable. `editing` is the single
 *  source of truth (which cell/field is open). A commit calls back with (id, fieldKey, nextValue) — the
 *  feature owns the write (optimistic mutation, API call). Omit the whole controller for a read-only surface. */
export interface EditController {
  editing: { rowId: string; fieldKey: string } | null
  begin: (rowId: string, fieldKey: string) => void
  commit: (rowId: string, fieldKey: string, value: unknown) => void
  cancel: () => void
  /** A field is editable when the schema allows it AND this resource isn't read-only for the principal. */
  canEdit?: (field: ResourceField) => boolean
}
