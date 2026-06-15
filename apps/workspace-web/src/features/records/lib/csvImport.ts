// next-UX records-plane B2 — CSV import mapping + cell coercion. Pure + unit-tested. Maps CSV columns to a
// type's fields (auto-match by name) and coerces string cells to the JS types the engine's schema expects
// (number / boolean / array), so a valid row passes validateRecordFields server-side. Empty cells are
// omitted (an optional field stays unset; a missing required field surfaces as a per-row import error).
import type { FieldDef } from '@/shared/records-view/types'

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Auto-map each CSV column (by header) to a field key — matching the normalized header against each
 *  field's label then key. No match → null (Skip). Each field is used at most once. */
export function autoMap(headers: readonly string[], fields: readonly FieldDef[]): (string | null)[] {
  const used = new Set<string>()
  return headers.map((h) => {
    const nh = norm(h)
    const hit = fields.find((f) => !used.has(f.key) && (norm(f.label ?? f.key) === nh || norm(f.key) === nh))
    if (hit) { used.add(hit.key); return hit.key }
    return null
  })
}

const NUMERIC = new Set(['number', 'currency', 'percent', 'rating', 'duration'])
const TRUE = new Set(['true', '1', 'yes', 'y', 't'])
const FALSE = new Set(['false', '0', 'no', 'n', 'f'])

/** Coerce one CSV cell to the JS value its field type expects. `undefined` → OMIT the field (empty cell).
 *  A number that doesn't parse / a bool that doesn't match is passed through as the raw string, so the
 *  server's validator reports a precise per-row error rather than silently dropping the value. */
export function coerceCell(raw: string, field: FieldDef): unknown {
  const v = raw.trim()
  if (v === '') return undefined
  if (NUMERIC.has(field.type)) { const n = Number(v); return Number.isFinite(n) ? n : v }
  if (field.type === 'checkbox') { const l = v.toLowerCase(); return TRUE.has(l) ? true : FALSE.has(l) ? false : v }
  if (field.type === 'multi_select') return v.split(';').map((s) => s.trim()).filter(Boolean)
  return v
}

/** Build the import payload: one `fields` object per CSV row from the column→field mapping. Skips unmapped
 *  columns + empty cells. `mapping[colIndex]` is the field key, or null to skip the column. */
export function buildImportRows(
  rows: readonly string[][], mapping: readonly (string | null)[], fields: readonly FieldDef[],
): Record<string, unknown>[] {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  return rows.map((cells) => {
    const out: Record<string, unknown> = {}
    mapping.forEach((key, col) => {
      if (!key) return
      const fd = byKey.get(key)
      if (!fd) return
      const val = coerceCell(cells[col] ?? '', fd)
      if (val !== undefined) out[key] = val
    })
    return out
  })
}
