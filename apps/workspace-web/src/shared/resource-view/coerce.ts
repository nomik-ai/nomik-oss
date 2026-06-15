// resource-view kit — the PURE inline-edit coercion: stored value ⇄ editor string, per SemanticFieldType.
// The inverse of fieldFormat's read presentation, on the WRITE path. React-free so the round-trip + the
// coercions the server validates against (currency dollars→minor units, datetime-local→RFC-3339, integer
// rounding) are gate-testable. The kit's <FieldEditor> shells are thin wrappers over these.
//
// This mirrors features/records/lib/fieldEdit.ts in behavior but lives in the SHARED kit so any resource
// surface (voice/finance/people/…) gets the same write semantics without a backwards shared→feature
// import. The records browser keeps its own copy for now; convergence onto this one is a follow-up once
// that feature's files are uncontested. The behaviors are pinned identical by coerce.test.ts.
import { isNumericType, type SemanticFieldType } from '@/shared/records-view/fieldFormat'

export type EditParse = { ok: true; value: unknown } | { ok: false; error: string }

/** Stored value → the string an <input> opens with. Currency shows DOLLARS (stored = minor units);
 *  datetime collapses an ISO instant to the 'YYYY-MM-DDTHH:MM' shape <input type=datetime-local> wants. */
export function toEditorString(value: unknown, type: SemanticFieldType): string {
  if (value === null || value === undefined) return ''
  switch (type) {
    case 'currency': {
      const cents = Number(value)
      return Number.isFinite(cents) ? String(cents / 100) : ''
    }
    case 'datetime': {
      const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(String(value))
      return m ? `${m[1]}T${m[2]}` : String(value)
    }
    default:
      return String(value)
  }
}

/** Editor string → the stored value, or a client-obvious error (NaN, bad date). An empty string CLEARS the
 *  field (`undefined`). The server stays the source of truth for required/enum/range (surfaced as a save toast). */
export function fromEditorString(raw: string, type: SemanticFieldType): EditParse {
  const s = raw.trim()
  if (s === '') return { ok: true, value: undefined }

  if (isNumericType(type)) {
    const n = Number(s)
    if (!Number.isFinite(n)) return { ok: false, error: 'Enter a number' }
    if (type === 'currency') return { ok: true, value: Math.round(n * 100) } // dollars → integer minor units
    if (type === 'rating' || type === 'duration') return { ok: true, value: Math.round(n) } // integer-typed
    return { ok: true, value: n } // number / percent keep fractional precision
  }

  if (type === 'datetime') {
    const d = new Date(s) // 'YYYY-MM-DDTHH:MM' (local) → the RFC-3339 instant the server accepts
    if (Number.isNaN(d.getTime())) return { ok: false, error: 'Invalid date/time' }
    return { ok: true, value: d.toISOString() }
  }

  // text · long_text · email · url · phone · date · single_select — the trimmed string as-is.
  return { ok: true, value: s }
}

/** The field types with NO inline cell editor in the generic kit — records-only computed values
 *  (relation/rollup/formula) and the rich/binary values a detail panel edits specially (rich_text/file/json). */
const NO_CELL_EDITOR: ReadonlySet<SemanticFieldType> = new Set([
  'relation', 'rollup', 'formula', 'rich_text', 'file', 'json',
])
export function isInlineEditable(type: SemanticFieldType): boolean {
  return !NO_CELL_EDITOR.has(type)
}

/** Stored multi_select value → the editor's selection array. Tolerates null/undefined/'' (→ []), a bare
 *  string (a legacy single value), and a real array; coerces members to strings and drops empties. */
export function toSelectionArray(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : value === null || value === undefined || value === '' ? [] : [value]
  return raw.map((v) => String(v)).filter((s) => s !== '')
}

/** Order-insensitive membership equality for two multi_select selections — lets the editor skip a no-op
 *  write when an open didn't actually change the set. */
export function sameSelection(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(b)
  return a.every((x) => set.has(x))
}

/** Stored json value → the textarea seed: pretty-printed structure, or '' for an absent value. */
export function formatJsonForEdit(value: unknown): string {
  if (value === null || value === undefined || value === '') return ''
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

/** Textarea string → the stored json value as PARSED STRUCTURE (never a raw string), or a client-obvious
 *  error. An empty string CLEARS the field. */
export function parseJsonInput(raw: string): EditParse {
  const s = raw.trim()
  if (s === '') return { ok: true, value: undefined }
  try { return { ok: true, value: JSON.parse(s) } } catch { return { ok: false, error: 'Invalid JSON' } }
}
