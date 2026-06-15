// resource-view kit — the detail panel's field list: every field (incl. the ones too wide for the table),
// each click-to-edit via the kit's <FieldEditor> with a richer affordance where the extra width helps
// (textarea for long/rich text, a JSON editor, a switch for booleans). The read renderer is shared with the
// table (FieldValue) so a value looks identical in both places.
import { useRef, useState, type ReactNode } from 'react'
import { cn, Switch, Textarea, TooltipHint } from '@nomik/ui'
import { PencilLine } from 'lucide-react'
import { FieldEditor } from './FieldEditor'
import { renderFieldValue } from './FieldValue'
import { formatJsonForEdit, parseJsonInput } from './coerce'
import { readField, type ResourceField, type ResourceSchema, type ResourceSection } from './types'

export interface DetailFieldsProps<T> {
  schema: ResourceSchema<T>
  item: T
  /** When given, fields are editable; the feature owns the write. Omit for a read-only panel. */
  onEditField?: (id: string, fieldKey: string, value: unknown) => void
  canEdit?: (field: ResourceField) => boolean
  currency?: string
}

export function DetailFields<T>(props: DetailFieldsProps<T>) {
  const { schema } = props
  const byKey = new Map(schema.fields.map((f) => [f.key, f]))
  const sections: ResourceSection[] = schema.sections?.length
    ? schema.sections
    : [{ fields: schema.fields.map((f) => f.key) }]
  return (
    <div className="space-y-5">
      {sections.map((section, i) => (
        <Section key={section.title ?? i} title={section.title} defaultCollapsed={section.collapsed}>
          <dl className="space-y-1">
            {section.fields.map((key) => {
              const field = byKey.get(key)
              if (!field) return null
              return <FieldRow key={key} {...props} field={field} />
            })}
          </dl>
        </Section>
      ))}
    </div>
  )
}

function Section({ title, defaultCollapsed, children }: { title?: string; defaultCollapsed?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(!defaultCollapsed)
  if (!title) return <>{children}</>
  return (
    <section className="space-y-2">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground hover:text-foreground">
        <span aria-hidden className={cn('transition-transform', open ? 'rotate-90' : '')}>›</span>{title}
      </button>
      {open && children}
    </section>
  )
}

function FieldRow<T>({ schema, item, field, onEditField, canEdit, currency }: DetailFieldsProps<T> & { field: ResourceField }) {
  const id = schema.getId(item)
  const value = readField(schema, item, field)
  const editable = !!onEditField && (canEdit ? canEdit(field) : true)
  const commit = (v: unknown) => onEditField?.(id, field.key, v)
  return (
    <div className="grid grid-cols-[10rem_1fr] items-start gap-3 rounded-md px-1 py-1.5 hover:bg-muted/30">
      <dt className="truncate pt-1 text-sm text-muted-foreground">
        {field.label ?? field.key}{field.required && <span className="ml-0.5 text-destructive" aria-hidden>*</span>}
      </dt>
      <dd className="min-w-0">
        <DetailValue field={field} value={value} onCommit={commit} editable={editable} currency={currency} />
      </dd>
    </div>
  )
}

function DetailValue({ field, value, onCommit, editable, currency }: {
  field: ResourceField; value: unknown; onCommit: (v: unknown) => void; editable: boolean; currency?: string
}) {
  const [editing, setEditing] = useState(false)
  // Escape discards the edit; since closing the editor blurs the textarea (which would otherwise commit),
  // this ref tells the blur handler to skip the commit on a discard.
  const cancelled = useRef(false)
  const readNode = renderFieldValue(value, field, { currency })

  if (!editable) return <span className="text-sm">{readNode}</span>

  // Long / rich text → a roomy textarea (the table can't show it; the panel can). Esc discards · Cmd/Ctrl+Enter
  // commits · blur commits.
  if (field.type === 'long_text' || field.type === 'rich_text') {
    if (editing) {
      return <Textarea autoFocus defaultValue={String(value ?? '')} rows={5} className="text-sm" aria-label={field.label ?? field.key}
        onKeyDown={(e) => {
          if (e.key === 'Escape') { e.preventDefault(); cancelled.current = true; setEditing(false) }
          else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.blur() }
        }}
        onBlur={(e) => {
          setEditing(false)
          if (cancelled.current) { cancelled.current = false; return } // Esc discarded — don't write
          onCommit(e.target.value.trim() === '' ? undefined : e.target.value)
        }} />
    }
    return (
      <button type="button" onClick={() => setEditing(true)} title={`Edit ${field.label ?? field.key}`}
        className="group w-full rounded px-1 py-0.5 text-left hover:bg-muted/30">
        {value ? <span className="whitespace-pre-wrap text-sm text-foreground">{String(value)}</span> : <span className="text-sm text-muted-foreground">—</span>}
      </button>
    )
  }

  if (field.type === 'json') return <JsonValue value={value} onCommit={onCommit} />

  if (field.type === 'checkbox') {
    return <Switch checked={value === true} onCheckedChange={(c) => onCommit(Boolean(c))} aria-label={field.label ?? field.key} />
  }

  // relation/rollup/formula/file have no generic editor → read-only here.
  if (field.type === 'relation' || field.type === 'rollup' || field.type === 'formula' || field.type === 'file') {
    return <span className="text-sm">{readNode}</span>
  }

  // multi_select falls through to the click-to-edit path — FieldEditor renders the chip popover.
  if (editing) {
    return <FieldEditor field={field} value={value} onCommit={(v) => { setEditing(false); onCommit(v) }} onCancel={() => setEditing(false)} />
  }
  return (
    <button type="button" onClick={() => setEditing(true)} title={`Edit ${field.label ?? field.key}`}
      className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left text-sm hover:bg-muted/50">
      <span className="min-w-0 truncate">{readNode}</span>
      <PencilLine className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
    </button>
  )
}

function JsonValue({ value, onCommit }: { value: unknown; onCommit: (v: unknown) => void }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [invalid, setInvalid] = useState(false)
  const start = () => { setDraft(formatJsonForEdit(value)); setInvalid(false); setEditing(true) }
  const commit = () => {
    const parsed = parseJsonInput(draft)
    if (!parsed.ok) { setInvalid(true); return }
    setEditing(false)
    onCommit(parsed.value)
  }
  if (editing) {
    return (
      <div className="space-y-1">
        <Textarea autoFocus value={draft} rows={6} aria-label="Edit JSON" aria-invalid={invalid || undefined}
          className={cn('font-mono text-code-xs', invalid && 'ring-1 ring-destructive')}
          onChange={(e) => { setDraft(e.target.value); if (invalid) setInvalid(false) }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') { e.preventDefault(); setEditing(false) }
            else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); commit() }
          }}
          onBlur={commit} />
        {invalid && <p className="text-code-xs text-destructive">Invalid JSON — fix it, or press Esc to cancel.</p>}
      </div>
    )
  }
  let text: string | null = null
  if (!(value == null || value === '')) { try { text = JSON.stringify(value) } catch { text = String(value) } }
  return (
    <TooltipHint label="Edit JSON">
      <button type="button" onClick={start} aria-label="Edit JSON"
        className="group flex w-full items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-muted/40">
        <span className="min-w-0 flex-1 truncate font-mono text-code-xs">
          {text ?? <span className="font-sans text-sm text-muted-foreground">—</span>}
        </span>
        <PencilLine className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" aria-hidden />
      </button>
    </TooltipHint>
  )
}
