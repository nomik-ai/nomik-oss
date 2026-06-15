// next-UX records-plane — the canonical FE contract types for a typed dataset row + its field defs.
// Mirrors the backend taxonomy (services/workspaces-api/.../records/domain/fieldSchema.ts); declared
// HERE so the frontend owns its contract view (the union is the API shape, not a backend import).
// Promoted to src/shared so every surface renders the SAME row model: the Records browser
// (features/records) AND the crew Board (features/board), which groups its task lanes through the
// shared view-model in ./recordViews. features/records/lib/fieldFormat re-exports these for its callers.

export type SemanticFieldType =
  | 'text' | 'long_text' | 'rich_text'
  | 'number' | 'currency' | 'percent' | 'rating' | 'duration'
  | 'checkbox'
  | 'date' | 'datetime'
  | 'email' | 'url' | 'phone'
  | 'single_select' | 'multi_select' | 'file' | 'json'
  | 'relation' | 'rollup' | 'formula' // §3.2-3.5 — relation surfaces record_link edges; rollup/formula derive computed values; file = an uploaded pointer; json = arbitrary structured value

export interface FieldDef {
  key: string
  type: SemanticFieldType
  label?: string
  options?: readonly string[]
  /** Required-on-create (mirrors the backend FieldDef, persisted via mig 225) — the form marks these. */
  required?: boolean
  /** Schema constraints the public define-type endpoint accepts (mirror the backend FieldDef). */
  maxLength?: number
  minimum?: number
  maximum?: number
  sortable?: boolean
  filterable?: boolean
  /** relation (§3.2): surfaces record_link edges — value comes from the record's `computed` block, not `fields`. */
  relation?: { kind: string; targetType: string; direction?: 'out' | 'in' }
  /** rollup (§3.3): an aggregate/lookup through a `via` relation field — value also comes from `computed`.
   *  `where` (optional) filters which linked records are aggregated (e.g. open pipeline = stage ∉ {won,lost}). */
  rollup?: {
    via: string; field: string; fn?: 'count' | 'sum' | 'avg' | 'min' | 'max'
    where?: { field: string; op: 'eq' | 'neq' | 'in' | 'not_in' | 'gt' | 'gte' | 'lt' | 'lte'; value: string | number | ReadonlyArray<string | number> }
  }
  /** formula (§3.4): a JSONata expression over this record's fields + computed values; value comes from `computed`. */
  formula?: { expr: string }
  /** Render hint for a computed (rollup/formula) value — the SemanticFieldType to format it as (e.g. a
   *  currency rollup → 'currency', else cents render raw). Display-only; mirrors the backend FieldDef. */
  display?: SemanticFieldType
}

/** A list-path record row: id + the promoted `values` map (the list query carries only promoted fields) +
 *  `title`, the row's identity field (always projected by the backend, even when un-promoted, so every view
 *  can show WHAT the row is). Read it through `recordViews.rowTitle`. */
export interface RecordListRow {
  id: string
  title?: string | null
  values: Record<string, unknown>
  /** §3.2-3.4 computed values (relation/rollup/formula), resolved batched server-side for the page so the
   *  table can render them as read-only columns. Present iff the type declares computed fields. */
  computed?: Record<string, unknown>
}
