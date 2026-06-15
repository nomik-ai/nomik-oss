// next-UX records-plane B2 · U2 — the saved-view config codec + browser helpers. The backend stores a
// view's `config` as OPAQUE JSONB (it owns no shape); the FRONTEND owns it. This decodes it TOLERANTLY
// (another client — or a future version — may write partial/unknown shapes; never throw, always land on
// safe defaults) and encodes the typed shape back. Pure, gate-tested independent of React/network.
import type { FieldDef } from '@/shared/records-view/types'
import { isValueless, type FilterOp, type FilterMatch } from './filterOps'

export type { FilterOp, FilterMatch }

export interface ViewSort {
  field: string
  dir: 'asc' | 'desc'
}

/** A filter on a promoted column (records list API: `?filter=field:op:value`). `op` defaults to 'eq';
 *  empty/notempty carry no `value`. See ./filterOps for the operator vocabulary + per-type rules. */
export interface RecordFilter {
  field: string
  op: FilterOp
  value?: string | number | boolean
}

/** The typed view of a table view's opaque config. name + sort + equality filters + column visibility.
 *  `visibleFields` = the ORDERED set of shown columns; **empty = show all** (the default — never "show
 *  none"). Older configs without it decode to [] → all-visible, so it stays backward-compatible. */
export interface RecordViewConfig {
  name: string
  sort: ViewSort | null
  filters: RecordFilter[]
  /** How the filters combine — 'all' (AND, default) | 'any' (OR). */
  match: FilterMatch
  visibleFields: string[]
  /** The single_select a kanban view groups by; null = auto-pick the first promoted single_select. */
  groupField: string | null
  /** The date/datetime a calendar view places on; null = auto-pick the first promoted date field. */
  dateField: string | null
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Read a ViewSort out of an unknown blob, or null if it isn't a valid {field, dir}. */
export function decodeSort(raw: unknown): ViewSort | null {
  if (!isObj(raw)) return null
  const field = raw.field
  const dir = raw.dir
  if (typeof field !== 'string' || !field) return null
  return { field, dir: dir === 'desc' ? 'desc' : 'asc' }
}

const FILTER_OP_SET = new Set<string>(['eq', 'neq', 'contains', 'gt', 'gte', 'lt', 'lte', 'empty', 'notempty'])

/** Read a RecordFilter[] out of an unknown blob. Tolerant: a missing/unknown `op` decodes to 'eq'
 *  (backward-compatible with the pre-operator `{field, value}` shape); empty/notempty keep no value; any
 *  other entry without a scalar value is dropped. */
export function decodeFilters(raw: unknown): RecordFilter[] {
  if (!Array.isArray(raw)) return []
  const out: RecordFilter[] = []
  for (const f of raw) {
    if (!isObj(f)) continue
    const field = f.field
    if (typeof field !== 'string' || !field) continue
    const op: FilterOp = typeof f.op === 'string' && FILTER_OP_SET.has(f.op) ? (f.op as FilterOp) : 'eq'
    if (isValueless(op)) { out.push({ field, op }); continue }
    const value = f.value
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue
    out.push({ field, op, value })
  }
  return out
}

/** Read a string[] out of an unknown blob; drops non-string / empty entries. */
export function decodeStringArray(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
}

/** Tolerant decode of an opaque view config → the typed shape. Never throws. */
export function decodeViewConfig(raw: unknown): RecordViewConfig {
  if (!isObj(raw)) return { name: '', sort: null, filters: [], match: 'all', visibleFields: [], groupField: null, dateField: null }
  return {
    name: typeof raw.name === 'string' ? raw.name : '',
    sort: decodeSort(raw.sort),
    filters: decodeFilters(raw.filters),
    match: raw.match === 'any' ? 'any' : 'all',
    visibleFields: decodeStringArray(raw.visibleFields),
    groupField: typeof raw.groupField === 'string' ? raw.groupField : null,
    dateField: typeof raw.dateField === 'string' ? raw.dateField : null,
  }
}

/** Encode the typed shape back to the JSONB document (round-trips with decode). */
export function encodeViewConfig(cfg: RecordViewConfig): Record<string, unknown> {
  return { name: cfg.name, sort: cfg.sort, filters: cfg.filters, match: cfg.match, visibleFields: cfg.visibleFields, groupField: cfg.groupField, dateField: cfg.dateField }
}

/** Flatten cursor-paginated pages → a single row list — the generic reducer, shared (single source of truth). */
export { flattenPages } from '@/shared/lib/listTable'

/** The default sort for a type = its first sortable (promoted) field, ascending; null if none. */
export function defaultSort(fields: readonly FieldDef[]): ViewSort | null {
  const first = fields.find((f) => f.sortable)
  return first ? { field: first.key, dir: 'asc' } : null
}

/** Validate a (possibly stale) sort against the LIVE schema: keep it only if its field is a current
 *  sortable field, else fall back to the type's default sort. The records surface seeds `sort` once from
 *  the schema present at mount, but the persisted React Query cache can rehydrate a pre-rename object_type
 *  (name→title in the CRM/goals/board cutovers) — so a seeded sort can reference a since-renamed field that
 *  the server 422s. This makes the surface self-heal to the current default when that happens. */
export function reconcileSort(sort: ViewSort | null, fields: readonly FieldDef[]): ViewSort | null {
  if (sort && fields.some((f) => f.sortable && f.key === sort.field)) return sort
  return defaultSort(fields)
}

/** Clicking a sortable header: same field → flip dir; a new field → that field ascending. */
export function nextSort(current: ViewSort | null, field: string): ViewSort {
  if (current && current.field === field) return { field, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { field, dir: 'asc' }
}
