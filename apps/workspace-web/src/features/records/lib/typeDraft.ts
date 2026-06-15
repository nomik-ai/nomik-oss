// next-UX records-plane B2 — the object-type BUILDER draft model: a pure, type-driven layer the builder
// dialog edits, plus validation that mirrors the engine's boundary guard (assertFieldDefs + key rules in
// services/workspaces-api/.../records/domain/fieldSchema.ts) so the UI never offers or saves a definition
// the engine would 422. See docs/specs/RECORDS-TYPE-BUILDER-SPEC.md.
import type { FieldDef, SemanticFieldType } from '@/shared/records-view/types'

/** Identifier-safety contract — object_type keys + field keys (matches FIELD_KEY_RE on the backend). */
export const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,40}$/

/** The 16 semantic types + human labels, in picker order. */
export const FIELD_TYPE_OPTIONS: { value: SemanticFieldType; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'long_text', label: 'Long text' },
  { value: 'rich_text', label: 'Rich text' },
  { value: 'number', label: 'Number' },
  { value: 'currency', label: 'Currency' },
  { value: 'percent', label: 'Percent' },
  { value: 'rating', label: 'Rating' },
  { value: 'duration', label: 'Duration' },
  { value: 'checkbox', label: 'Checkbox' },
  { value: 'date', label: 'Date' },
  { value: 'datetime', label: 'Date & time' },
  { value: 'email', label: 'Email' },
  { value: 'url', label: 'URL' },
  { value: 'phone', label: 'Phone' },
  { value: 'single_select', label: 'Single select' },
  { value: 'multi_select', label: 'Multi-select' },
  { value: 'file', label: 'Attachment' },
  { value: 'json', label: 'JSON' },
  { value: 'relation', label: 'Relation' },
  { value: 'rollup', label: 'Rollup / lookup' },
  { value: 'formula', label: 'Formula' },
]

const SELECT_TYPES: ReadonlySet<string> = new Set(['single_select', 'multi_select'])
/** Select-family fields require options. */
export const needsOptions = (type: string): boolean => SELECT_TYPES.has(type)
/** multi_select (array-typed) + relation/rollup (edge/computed) can't become a generated column, so they
 *  can't be sortable/filterable. Everything else promotes (promotablePgType is non-null). */
const NON_PROMOTABLE: ReadonlySet<string> = new Set(['multi_select', 'relation', 'rollup', 'formula', 'rich_text', 'file', 'json'])
/** Sort-promotable (a scalar btree expression index). multi_select is NOT — see isFilterOnly. */
export const isPromotable = (type: string): boolean => !NON_PROMOTABLE.has(type)
/** §3.8 — filterable but never sortable: multi_select promotes to a per-type GIN index serving the
 *  has/has_any/has_all membership operators; an array has no scalar order. */
export const isFilterOnly = (type: string): boolean => type === 'multi_select'

/** One editable field row. `options` is the raw comma input (parsed on build). An `existing` field
 *  carries its `originalKey`: editing the key becomes an explicit RENAME on save (§3.7 — def + data +
 *  index move together), never a remove+add purge. */
export interface DraftField {
  key: string
  /** Edit mode: the key as loaded — a diff against `key` on save = a rename. */
  originalKey?: string
  label: string
  type: SemanticFieldType
  required: boolean
  sortable: boolean
  filterable: boolean
  options: string
  existing: boolean
  // relation config (type='relation') — kind = relation_kind, target = the linked object_type key.
  relKind?: string
  relTarget?: string
  relDirection?: 'out' | 'in'
  // rollup config (type='rollup') — via = a relation field key on this type; fn '' = lookup (first value).
  rollVia?: string
  rollField?: string
  rollFn?: 'count' | 'sum' | 'avg' | 'min' | 'max' | ''
  // §3.3-filter — OPTIONAL filtered rollup: aggregate only linked records matching this predicate.
  rollWhereField?: string
  rollWhereOp?: 'eq' | 'neq' | 'in' | 'not_in' | 'gt' | 'gte' | 'lt' | 'lte'
  rollWhereValue?: string // comma-separated for in/not_in
  // formula config (type='formula') — a JSONata expression over the record's fields + computed values.
  formExpr?: string
}

/** Operators for a filtered-rollup `where` (mirrors the backend ROLLUP_WHERE_OPS). */
export const ROLLUP_WHERE_OPTIONS = [
  { value: 'eq', label: 'is' }, { value: 'neq', label: 'is not' },
  { value: 'in', label: 'is any of' }, { value: 'not_in', label: 'is none of' },
  { value: 'gt', label: '>' }, { value: 'gte', label: '≥' }, { value: 'lt', label: '<' }, { value: 'lte', label: '≤' },
] as const

export interface TypeDraft {
  key: string
  label: string
  fields: DraftField[]
}

export const emptyField = (): DraftField =>
  ({ key: '', label: '', type: 'text', required: false, sortable: false, filterable: false, options: '', existing: false })

/** Seed a draft from an existing type (edit mode) — every field is `existing` and carries its
 *  `originalKey`, so the builder can diff a key edit into an explicit RENAME (§3.7) on save. */
export function draftFromType(t: { key: string; label: string; fields: readonly FieldDef[] }): TypeDraft {
  return {
    key: t.key,
    label: t.label,
    fields: t.fields.map((f) => ({
      key: f.key,
      originalKey: f.key,
      label: f.label ?? '',
      type: f.type,
      required: !!f.required,
      sortable: !!f.sortable,
      filterable: !!f.filterable,
      options: (f.options ?? []).join(', '),
      existing: true,
      relKind: f.relation?.kind,
      relTarget: f.relation?.targetType,
      relDirection: f.relation?.direction,
      rollVia: f.rollup?.via,
      rollField: f.rollup?.field,
      rollFn: f.rollup?.fn,
      rollWhereField: f.rollup?.where?.field,
      rollWhereOp: f.rollup?.where?.op,
      rollWhereValue: f.rollup?.where ? (Array.isArray(f.rollup.where.value) ? f.rollup.where.value.join(', ') : String(f.rollup.where.value)) : undefined,
      formExpr: f.formula?.expr,
    })),
  }
}

/** A lowercase snake_case key suggested from a label, clamped to the key-regex shape. */
export function slugify(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 41)
  if (!s) return ''
  return /^[a-z]/.test(s) ? s : `f_${s}`.slice(0, 41)
}

const parseOptions = (raw: string): string[] => raw.split(',').map((s) => s.trim()).filter(Boolean)

export interface DraftErrors { form: string[]; field: Record<number, string> }

/** Validation mirroring the engine (assertFieldDefs + key rules). Empty `form` AND empty `field`
 *  (with ≥1 field) = ready to save. The object_type key is only validated for a NEW type (it's
 *  immutable on edit — it's the upsert conflict key). */
export function validateDraft(d: TypeDraft, opts: { isNew: boolean }): DraftErrors {
  const form: string[] = []
  const field: Record<number, string> = {}
  if (!d.label.trim()) form.push('A label is required.')
  if (opts.isNew && !FIELD_KEY_RE.test(d.key)) form.push('Key must be snake_case (a–z, 0–9, _), starting with a letter.')
  if (d.fields.length === 0) form.push('Add at least one field.')
  const seen = new Set<string>()
  d.fields.forEach((f, i) => {
    if (!FIELD_KEY_RE.test(f.key)) { field[i] = 'Key must be snake_case, starting with a letter.'; return }
    if (seen.has(f.key)) { field[i] = `Duplicate field key “${f.key}”.`; return }
    seen.add(f.key)
    if (needsOptions(f.type) && parseOptions(f.options).length === 0) {
      field[i] = `${f.type === 'single_select' ? 'Single' : 'Multi'}-select needs at least one option.`
    }
    if (f.type === 'relation' && (!FIELD_KEY_RE.test(f.relKind ?? '') || !FIELD_KEY_RE.test(f.relTarget ?? ''))) {
      field[i] = 'Relation needs a kind + target type (snake_case).'
    }
    if (f.type === 'rollup' && (!FIELD_KEY_RE.test(f.rollVia ?? '') || !FIELD_KEY_RE.test(f.rollField ?? ''))) {
      field[i] = 'Rollup needs a “via” relation field + a target field (snake_case).'
    }
    // A filtered rollup is OPTIONAL, but if a filter field is given it must be complete + valid.
    if (f.type === 'rollup' && (f.rollWhereField ?? '').trim() && (!FIELD_KEY_RE.test(f.rollWhereField ?? '') || !f.rollWhereOp || !(f.rollWhereValue ?? '').trim())) {
      field[i] = 'Rollup filter needs a field (snake_case), an operator, and a value.'
    }
    if (f.type === 'formula' && !(f.formExpr ?? '').trim()) {
      field[i] = 'Formula needs an expression.'
    }
  })
  return { form, field }
}

export const isValidDraft = (e: DraftErrors): boolean => e.form.length === 0 && Object.keys(e.field).length === 0

/** Build the wire payload (clean FieldDef[]) from a validated draft. Drops UI-only fields; sets `options`
 *  only for select types; clears sortable/filterable on multi_select (the engine can't promote it). */
export function toDefinition(d: TypeDraft): { key: string; label: string; fields: FieldDef[] } {
  const fields: FieldDef[] = d.fields.map((f) => {
    const def: FieldDef = { key: f.key, type: f.type }
    if (f.label.trim()) def.label = f.label.trim()
    if (f.required) def.required = true
    if (needsOptions(f.type)) def.options = parseOptions(f.options)
    if (isPromotable(f.type)) {
      if (f.sortable) def.sortable = true
      if (f.filterable) def.filterable = true
    } else if (isFilterOnly(f.type) && f.filterable) {
      def.filterable = true // §3.8 multi_select — GIN-promoted, membership filters only (never sortable)
    }
    if (f.type === 'relation' && f.relKind && f.relTarget) {
      def.relation = { kind: f.relKind, targetType: f.relTarget, ...(f.relDirection ? { direction: f.relDirection } : {}) }
    }
    if (f.type === 'rollup' && f.rollVia && f.rollField) {
      const rollup: NonNullable<FieldDef['rollup']> = { via: f.rollVia, field: f.rollField, ...(f.rollFn ? { fn: f.rollFn } : {}) }
      if ((f.rollWhereField ?? '').trim() && f.rollWhereOp && (f.rollWhereValue ?? '').trim()) {
        const op = f.rollWhereOp
        const raw = (f.rollWhereValue ?? '').trim()
        const value = op === 'in' || op === 'not_in' ? raw.split(',').map((s) => s.trim()).filter(Boolean)
          : op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte' ? Number(raw)
            : raw
        rollup.where = { field: f.rollWhereField!.trim(), op, value }
      }
      def.rollup = rollup
    }
    if (f.type === 'formula' && f.formExpr?.trim()) {
      def.formula = { expr: f.formExpr.trim() }
    }
    return def
  })
  return { key: d.key, label: d.label.trim(), fields }
}
