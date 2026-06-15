// next-UX records-plane §4 — the filter-operator vocabulary as a pure, type-driven module the
// FilterBuilder UI and the wire encoder both read. Mirrors the backend FilterOp set + per-type rules
// (services/workspaces-api/.../records/domain/types.ts, RecordsController.parseFilters,
// PostgresRecordsRepository.filterClause) so the surface never offers an operator the engine rejects.
// See docs/specs/RECORDS-SEARCH-FILTER-SPEC.md.
import type { FieldDef } from '@/shared/records-view/types'

export type FilterOp = 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'empty' | 'notempty' | 'has' | 'has_any' | 'has_all'
/** How a query's filters combine — 'all' = AND (default), 'any' = OR (a flat group; nested trees are deferred). */
export type FilterMatch = 'all' | 'any'

/** Operators that take no value (compile to IS [NOT] NULL server-side). */
export const isValueless = (op: FilterOp): boolean => op === 'empty' || op === 'notempty'

// Semantic field types that behave alike for filtering (matches the backend promotablePgType buckets).
// Exported as the SINGLE source the live filter-match predicate (recordsLive.valueSatisfiesFilter) reads
// too — so the UI's operator menu and the client-side eviction predicate can never bucket a type two ways.
export const TEXTUAL_TYPES: ReadonlySet<string> = new Set(['text', 'long_text', 'email', 'url', 'phone'])
export const NUMERIC_TYPES: ReadonlySet<string> = new Set(['number', 'currency', 'percent', 'rating', 'duration'])
export const TEMPORAL_TYPES: ReadonlySet<string> = new Set(['date', 'datetime'])

/** The operators offered for a field, by its semantic type. Array order = the dropdown order. */
export function operatorsForField(type: string): FilterOp[] {
  if (TEXTUAL_TYPES.has(type)) return ['contains', 'eq', 'neq', 'empty', 'notempty']
  if (NUMERIC_TYPES.has(type) || TEMPORAL_TYPES.has(type)) return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty']
  if (type === 'single_select') return ['eq', 'neq', 'empty', 'notempty']
  if (type === 'multi_select') return ['has', 'has_any', 'has_all', 'empty', 'notempty'] // §3.8 — GIN membership, filter-only
  if (type === 'checkbox') return ['eq']
  return ['eq', 'neq', 'empty', 'notempty'] // safe default for any other filterable type
}

/** A short, human operator label — temporal types read "after/before" for the comparison ops. */
export function opLabel(op: FilterOp, type: string): string {
  const temporal = TEMPORAL_TYPES.has(type)
  switch (op) {
    case 'eq': return 'is'
    case 'neq': return 'is not'
    case 'contains': return 'contains'
    case 'gt': return temporal ? 'after' : '>'
    case 'gte': return temporal ? 'on or after' : '≥'
    case 'lt': return temporal ? 'before' : '<'
    case 'lte': return temporal ? 'on or before' : '≤'
    case 'empty': return 'is empty'
    case 'notempty': return 'is not empty'
    case 'has': return 'has'
    case 'has_any': return 'has any of'
    case 'has_all': return 'has all of'
  }
}

/** The default operator a fresh filter row gets for a field (contains for text, membership for
 *  multi_select, equality otherwise). */
export function defaultOp(type: string): FilterOp {
  if (type === 'multi_select') return 'has'
  return TEXTUAL_TYPES.has(type) ? 'contains' : 'eq'
}

/** Which value control the builder renders for a (field, operator) pair. */
export type ValueControl = 'none' | 'text' | 'number' | 'date' | 'datetime' | 'select' | 'checkbox'
export function valueControl(field: FieldDef, op: FilterOp): ValueControl {
  if (isValueless(op)) return 'none'
  if (field.type === 'single_select') return 'select'
  // §3.8 multi_select: `has` picks ONE option; has_any/has_all take a comma-separated option list.
  if (field.type === 'multi_select') return op === 'has' ? 'select' : 'text'
  if (field.type === 'checkbox') return 'checkbox'
  if (field.type === 'date') return 'date'
  if (field.type === 'datetime') return 'datetime'
  if (NUMERIC_TYPES.has(field.type)) return 'number'
  return 'text'
}

/** A filter is "complete" (worth sending to the engine) when it's valueless OR carries a value. The
 *  builder holds half-typed rows; the surface sends only complete ones — so an empty `contains` never
 *  fires a match-everything query, and a half-built row doesn't reset the grid mid-edit. */
export const isCompleteFilter = (f: { op: FilterOp; value?: string | number | boolean }): boolean =>
  isValueless(f.op) || (f.value !== undefined && f.value !== '')
