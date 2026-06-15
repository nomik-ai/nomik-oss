// next-UX records-plane B2 · U2 — Form layout: a create-record form over the FULL field schema (every
// field, not just the promoted subset the list shows). Reuses the U1 fieldEdit coercions on submit, so
// currency dollars→minor units, integer rounding, datetime→RFC-3339 are identical to inline editing.
// Required/enum/range stay the server's job (a 422 → toast). On success the row appears in the other
// layouts (the list query is invalidated by useCreateRecord).
import { useState } from 'react'
import { Button, Card, Checkbox, Input, SimpleSelect, Switch, Textarea } from '@nomik/ui'
import { toast } from 'sonner'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { fromEditorString } from '../lib/fieldEdit'
import { useCreateRecord } from '../hooks/useRecords'
import type { FieldDef, ObjectType } from '../api/types'

type Draft = Record<string, string | boolean | string[]>

const initialDraft = (fields: FieldDef[]): Draft =>
  Object.fromEntries(fields.map((f) => [f.key, f.type === 'checkbox' ? false : f.type === 'multi_select' ? [] : '']))

/** Coerce the per-field draft into the `fields` payload the API validates (omitting empties). */
function buildFields(fields: FieldDef[], draft: Draft): { fields: Record<string, unknown> } | { error: string } {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const raw = draft[f.key]
    if (f.type === 'checkbox') { out[f.key] = raw === true; continue }
    if (f.type === 'multi_select') { if (Array.isArray(raw) && raw.length) out[f.key] = raw; continue }
    const parsed = fromEditorString(String(raw ?? ''), f.type)
    if (!parsed.ok) return { error: `${f.label ?? f.key}: ${parsed.error}` }
    if (parsed.value !== undefined) out[f.key] = parsed.value
  }
  return { fields: out }
}

export function FormView({ wsId, type }: { wsId: string; type: ObjectType }) {
  const [draft, setDraft] = useState<Draft>(() => initialDraft(type.fields))
  const create = useCreateRecord(wsId, type.key)
  const set = (key: string, value: Draft[string]) => setDraft((d) => ({ ...d, [key]: value }))

  const submit = () => {
    const built = buildFields(type.fields, draft)
    if ('error' in built) { toast.error('Check the form', { description: built.error }); return }
    create.mutate(built.fields, {
      onSuccess: () => { setDraft(initialDraft(type.fields)); toast.success(`${type.label} created`) },
      onError: (err) => toast.error(`Couldn’t create ${type.label.toLowerCase()}`, { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <Card padding="none" className="mx-auto max-w-xl">
    <form
      className="space-y-4 p-5"
      onSubmit={(e) => { e.preventDefault(); submit() }}
    >
      {type.fields.map((f) => (
        <div key={f.key} className="space-y-1.5">
          <label htmlFor={`f-${f.key}`} className="block text-sm font-medium text-foreground">
            {f.label ?? f.key}{f.required && <span className="ml-0.5 text-destructive" aria-hidden>*</span>}
          </label>
          <FieldControl field={f} value={draft[f.key]} onChange={(v) => set(f.key, v)} />
        </div>
      ))}
      <div className="flex justify-end gap-2 pt-1">
        <Button type="button" variant="ghost" onClick={() => setDraft(initialDraft(type.fields))} disabled={create.isPending}>Clear</Button>
        <Button type="submit" disabled={create.isPending}>{create.isPending ? 'Creating…' : `Create ${type.label}`}</Button>
      </div>
    </form>
    </Card>
  )
}

function FieldControl({ field, value, onChange }: { field: FieldDef; value: Draft[string]; onChange: (v: Draft[string]) => void }) {
  const id = `f-${field.key}`
  switch (field.type) {
    case 'checkbox':
      return <Switch id={id} checked={value === true} onCheckedChange={(c) => onChange(Boolean(c))} />
    case 'long_text':
      return <Textarea id={id} rows={3} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
    case 'single_select':
      return (
        <SimpleSelect
          aria-label={field.label ?? field.key}
          value={String(value ?? '')}
          onValueChange={(v) => onChange(v)}
          options={[{ value: '', label: '—' }, ...(field.options ?? []).map((o) => ({ value: o, label: o }))]}
        />
      )
    case 'multi_select': {
      const sel = Array.isArray(value) ? value : []
      return (
        <div className="flex flex-wrap gap-3">
          {(field.options ?? []).map((o) => (
            <label key={o} className="flex items-center gap-1.5 text-sm">
              <Checkbox checked={sel.includes(o)}
                onCheckedChange={(c) => onChange(c ? [...sel, o] : sel.filter((x) => x !== o))} />
              {o}
            </label>
          ))}
        </div>
      )
    }
    case 'date':
    case 'datetime':
      return <Input id={id} type={field.type === 'date' ? 'date' : 'datetime-local'} value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
    default: { // text · email · url · phone · number · currency · percent · rating · duration
      const numeric = field.type === 'number' || field.type === 'currency' || field.type === 'percent' || field.type === 'rating' || field.type === 'duration'
      return <Input id={id} inputMode={numeric ? 'decimal' : undefined}
        placeholder={field.type === 'currency' ? 'dollars' : undefined}
        value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
    }
  }
}
