// next-UX records-plane #9 (concurrency / multiplayer) — the PURE filter-match predicate + the infinite-
// list page transforms behind optimistic filter-eviction. React/network-free so it's gate-tested
// independent of TanStack Query.
//
// The predicate MIRRORS the engine (services/workspaces-api/.../records/PostgresRecordsRepository
// .filterClause) op-for-op, so a client-side eviction can never disagree with the next server refetch:
//   • empty → IS NULL · notempty → IS NOT NULL ('' is NOT null, matching fields->>'k')
//   • contains → ILIKE '%v%' (case-INSENSITIVE substring, text columns only)
//   • eq/neq (text/select) → case-SENSITIVE `=`/`<>`; (checkbox) → boolean; (numeric/temporal) → typed
//   • gt/gte/lt/lte → cast to the column pg type, compare
//   • SQL three-valued logic: any value-bearing comparison against a NULL cell is UNKNOWN → the row is
//     EXCLUDED, so a NULL value fails eq AND neq AND every ordering op (not just eq).
// See docs/specs/RECORDS-CONCURRENCY-SPEC.md.
import type { InfiniteData } from '@tanstack/react-query'
import { NUMERIC_TYPES, TEMPORAL_TYPES, type FilterOp } from './filterOps'
import { decodeFilters, type RecordFilter, type FilterMatch } from './viewConfig'
import type { RecordPage, RecordListRow } from '../api/types'

const isNullish = (v: unknown): boolean => v === null || v === undefined
const boolOf = (v: unknown): boolean => v === true || v === 'true' || v === 1 || v === '1'
/** Parse a temporal scalar (ISO date / datetime / epoch ms / Date) to ms-since-epoch, or NaN. */
const toTime = (v: unknown): number => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v)))

/** One ordered comparison for the six value-bearing comparison ops — JS `<` is defined on numbers,
 *  ms-timestamps AND strings, so a single comparator covers every typed branch. */
function compare(op: FilterOp, a: number | string, b: number | string): boolean {
  switch (op) {
    case 'eq': return a === b
    case 'neq': return a !== b
    case 'gt': return a > b
    case 'gte': return a >= b
    case 'lt': return a < b
    case 'lte': return a <= b
    default: return false   // contains/empty/notempty are handled before compare() is reached
  }
}

/** Does ONE promoted cell value satisfy ONE filter, given the field's semantic type? */
export function valueSatisfiesFilter(value: unknown, op: FilterOp, filterValue: unknown, type: string | undefined): boolean {
  if (op === 'empty') return isNullish(value)
  if (op === 'notempty') return !isNullish(value)
  if (isNullish(value)) return false                   // value-bearing op on a NULL/absent cell → excluded
  if (op === 'contains') return String(value).toLowerCase().includes(String(filterValue ?? '').toLowerCase())
  // §3.8 multi_select membership — mirrors the server's @> / ?| / ?& exactly: the cell is the stored
  // option array; has = one value; has_any/has_all = a comma-separated list (the wire format).
  if (op === 'has' || op === 'has_any' || op === 'has_all') {
    const arr = Array.isArray(value) ? value.map(String) : []
    if (op === 'has') return arr.includes(String(filterValue ?? ''))
    const list = String(filterValue ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    if (list.length === 0) return false
    return op === 'has_any' ? list.some((v) => arr.includes(v)) : list.every((v) => arr.includes(v))
  }

  if (NUMERIC_TYPES.has(type ?? '')) {
    const a = Number(value); const b = Number(filterValue)
    return !Number.isNaN(a) && !Number.isNaN(b) && compare(op, a, b)
  }
  if (TEMPORAL_TYPES.has(type ?? '')) {
    const a = toTime(value); const b = toTime(filterValue)
    // Unparseable on either side → exact-string compare (lexicographic on same-format ISO dates is correct).
    return Number.isNaN(a) || Number.isNaN(b) ? compare(op, String(value), String(filterValue)) : compare(op, a, b)
  }
  if (type === 'checkbox') return compare(op, +boolOf(value), +boolOf(filterValue))
  return compare(op, String(value), String(filterValue))   // text / single_select / default
}

/** Does a row (its promoted `values`) still belong in a view with these filters? Empty filters → always
 *  (the engine adds no predicate). 'all' = AND (default), 'any' = OR. Only STRUCTURED filters are
 *  evaluated — free-text search spans the full (incl. unpromoted) doc the list row doesn't carry, so
 *  search-narrowing is reconciled by refetch, never by optimistic eviction. */
export function rowMatchesFilters(
  values: Record<string, unknown>,
  filters: readonly RecordFilter[],
  match: FilterMatch,
  fieldType: (key: string) => string | undefined,
): boolean {
  if (filters.length === 0) return true
  const hit = (f: RecordFilter) => valueSatisfiesFilter(values[f.field], f.op, f.value, fieldType(f.field))
  return match === 'any' ? filters.some(hit) : filters.every(hit)
}

/** O(1) field-type resolver from a type's field defs — the predicate's `fieldType` argument. */
export function fieldTypeResolver(fields: ReadonlyArray<{ key: string; type: string }>): (key: string) => string | undefined {
  const byKey = new Map(fields.map((f) => [f.key, f.type]))
  return (key) => byKey.get(key)
}

// ── infinite-list page transforms (pure, structure-preserving) ────────────────────
const transformPages = (data: InfiniteData<RecordPage>, fn: (items: RecordListRow[]) => RecordListRow[]): InfiniteData<RecordPage> =>
  ({ ...data, pages: data.pages.map((p) => ({ ...p, items: fn(p.items) })) })

/** Set one promoted cell on a row across all pages — the optimistic paint + the success reconcile. */
export const setCellInPages = (data: InfiniteData<RecordPage>, id: string, field: string, value: unknown): InfiniteData<RecordPage> =>
  transformPages(data, (items) => items.map((it) => (it.id === id ? { ...it, values: { ...it.values, [field]: value } } : it)))

/** Remove a row from all pages — the optimistic filter-eviction. */
export const removeRowFromPages = (data: InfiniteData<RecordPage>, id: string): InfiniteData<RecordPage> =>
  transformPages(data, (items) => items.filter((it) => it.id !== id))

/** Find a row across all pages, or undefined. */
export function findRowInPages(data: InfiniteData<RecordPage>, id: string): RecordListRow | undefined {
  for (const p of data.pages) {
    const hit = p.items.find((it) => it.id === id)
    if (hit) return hit
  }
  return undefined
}

// ── per-variant eviction decision ─────────────────────────────────────────────────
// The list cache holds many variants (one per sort/filter/search combo); a row may still belong in a
// differently-filtered cached view, so eviction is decided PER variant by reading the filters out of its
// query key: ['records-list', ws, type, sortField, sortDir, JSON.stringify(filters), match, search].
const safeJson = (s: string): unknown => { try { return JSON.parse(s) } catch { return [] } }

export function parseListKey(key: readonly unknown[]): { filters: RecordFilter[]; match: FilterMatch } {
  return {
    filters: decodeFilters(typeof key[5] === 'string' ? safeJson(key[5]) : key[5]), // tolerant → malformed key never evicts
    match: key[6] === 'any' ? 'any' : 'all',
  }
}

/** Given the cached list variants + a row's authoritative post-edit values, decide which variants must
 *  drop the row. A variant evicts iff: the edited field participates in ITS filters (else membership can't
 *  have changed) AND it currently shows the row AND the row no longer satisfies those filters. Pure —
 *  returns the keys to evict; the caller does the setQueryData + snapshot/undo. */
export function variantsToEvict(
  variants: ReadonlyArray<readonly [readonly unknown[], InfiniteData<RecordPage> | undefined]>,
  id: string,
  newValues: Record<string, unknown>,
  editedField: string,
  fieldType: (key: string) => string | undefined,
): (readonly unknown[])[] {
  const out: (readonly unknown[])[] = []
  for (const [key, data] of variants) {
    if (!data) continue
    const { filters, match } = parseListKey(key)
    if (!filters.some((f) => f.field === editedField)) continue   // edited field absent → membership unchanged
    if (!findRowInPages(data, id)) continue                       // this variant doesn't show the row
    if (rowMatchesFilters(newValues, filters, match, fieldType)) continue // still belongs
    out.push(key)
  }
  return out
}
