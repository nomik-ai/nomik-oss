// Pure helpers for a sortable, cursor-paginated list table — shared by the suite modules' record tables
// (CRM/Finance/Support) and the records browser's page reducer. No React, no domain. (The records
// saved-view codec keeps its own ViewSort-based `nextSort` in features/records/lib/viewConfig — that one
// is null-aware and coupled to the persisted view config, a different contract from this header toggle.)
export type SortDir = 'asc' | 'desc'
export interface SortState { field: string; dir: SortDir }

/** Clicking a header: same field → flip direction; a new field → that field ascending. */
export function nextSort(current: SortState, field: string): SortState {
  if (current.field === field) return { field, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { field, dir: 'asc' }
}

/** Flatten cursor-paginated pages → a single row list (the infinite-query reducer). */
export function flattenPages<T>(pages: ReadonlyArray<{ items: T[] }> | undefined): T[] {
  return (pages ?? []).flatMap((p) => p.items)
}
