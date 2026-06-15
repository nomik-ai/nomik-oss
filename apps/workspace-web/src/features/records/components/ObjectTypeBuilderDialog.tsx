// next-UX records-plane B2 — the OWNER-gated object-type builder: define a new record type (key + label +
// fields) or edit a custom type's fields, in the UI, persisting via the idempotent defineObjectType upsert.
// Validation mirrors the engine (../lib/typeDraft → assertFieldDefs) so Save is only enabled for a definition
// the engine will accept; a server-side conflict (e.g. a globally-typed promoted column) surfaces as a toast.
// See docs/specs/RECORDS-TYPE-BUILDER-SPEC.md.
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Plus, X } from 'lucide-react'
import {
  Button, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, Icon, Input, Label, SimpleSelect,
  Skeleton, StateBanner, Switch, cn,
} from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { recordsApi } from '../api/recordsApi'
import { useDefineObjectType, useObjectType } from '../hooks/useRecords'
import {
  FIELD_TYPE_OPTIONS, ROLLUP_WHERE_OPTIONS, draftFromType, emptyField, isFilterOnly, isPromotable, isValidDraft, needsOptions, slugify, toDefinition,
  validateDraft, type DraftField, type TypeDraft,
} from '../lib/typeDraft'
import type { SemanticFieldType } from '@/shared/records-view/types'

export function ObjectTypeBuilderDialog({ wsId, mode, objectType, onClose, onSaved }: {
  wsId: string
  mode: 'create' | 'edit'
  objectType?: string                 // edit mode: the type key to load
  onClose: () => void
  onSaved: (key: string) => void
}) {
  // Edit mode loads the full type (the picker carries only summaries — no fields).
  const existing = useObjectType(wsId, mode === 'edit' ? (objectType ?? '') : '')
  const loading = mode === 'edit' && existing.isLoading
  const notFound = mode === 'edit' && !existing.isLoading && !existing.data
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{mode === 'edit' ? `Edit “${existing.data?.label ?? objectType}”` : 'New record type'}</DialogTitle>
        </DialogHeader>
        {loading ? (
          <div className="space-y-2 py-2" aria-busy="true">{[0, 1, 2].map((i) => <Skeleton key={i} variant="block" className="h-10 w-full" />)}</div>
        ) : notFound ? (
          <StateBanner tone="error" title="Type not found" body="This type isn’t registered in this workspace." />
        ) : (
          <BuilderForm
            wsId={wsId} mode={mode} onClose={onClose} onSaved={onSaved}
            initial={mode === 'edit' && existing.data ? draftFromType(existing.data) : { key: '', label: '', fields: [emptyField()] }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function BuilderForm({ wsId, mode, initial, onClose, onSaved }: {
  wsId: string; mode: 'create' | 'edit'; initial: TypeDraft; onClose: () => void; onSaved: (key: string) => void
}) {
  const [draft, setDraft] = useState<TypeDraft>(initial)
  const [keyTouched, setKeyTouched] = useState(false)
  const define = useDefineObjectType(wsId)
  const errors = useMemo(() => validateDraft(draft, { isNew: mode === 'create' }), [draft, mode])
  const valid = isValidDraft(errors)

  // Auto-suggest the key from the label until the user edits the key themselves (create only).
  const setLabel = (label: string) => setDraft((d) => ({ ...d, label, key: mode === 'create' && !keyTouched ? slugify(label) : d.key }))
  const setKey = (key: string) => { setKeyTouched(true); setDraft((d) => ({ ...d, key })) }
  const patchField = (i: number, p: Partial<DraftField>) => setDraft((d) => ({ ...d, fields: d.fields.map((f, idx) => (idx === i ? { ...f, ...p } : f)) }))
  const addField = () => setDraft((d) => ({ ...d, fields: [...d.fields, emptyField()] }))
  const removeField = (i: number) => setDraft((d) => ({ ...d, fields: d.fields.filter((_, idx) => idx !== i) }))

  const [renaming, setRenaming] = useState(false)
  const submit = async () => {
    if (!valid || renaming) return
    // §3.7 — a key edit on an existing field is an explicit RENAME (def + data + index move together),
    // issued BEFORE the redefine so the define diff never reads it as remove+add (which would purge).
    const renames = mode === 'edit'
      ? draft.fields.filter((f) => f.existing && f.originalKey && f.key !== f.originalKey).map((f) => ({ from: f.originalKey!, to: f.key }))
      : []
    if (renames.length > 0) {
      setRenaming(true)
      try {
        for (const r of renames) {
          const { warnings } = await recordsApi.renameField(wsId, draft.key, r.from, r.to)
          for (const w of warnings ?? []) toast.warning('Check your formulas', { description: w })
        }
      } catch (err) {
        toast.error(`Couldn’t rename “${renames[0].from}”`, { description: extractApiErrorMessage(err) })
        setRenaming(false)
        return
      }
      setRenaming(false)
    }
    define.mutate(toDefinition(draft), {
      onSuccess: () => { toast.success(mode === 'create' ? `Created “${draft.label.trim()}”` : 'Type updated'); onSaved(draft.key) },
      onError: (err) => toast.error(mode === 'create' ? 'Couldn’t create the type' : 'Couldn’t update the type', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <>
      <div className="max-h-[60vh] space-y-3 overflow-y-auto pr-1">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="ot-label">Label</Label>
            <Input id="ot-label" autoFocus value={draft.label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Lead" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="ot-key">Key</Label>
            <Input id="ot-key" value={draft.key} onChange={(e) => setKey(e.target.value)} disabled={mode === 'edit'}
              placeholder="lead" className="font-mono text-sm" />
            <p className="text-code-xs text-muted-foreground">{mode === 'edit' ? 'The key is fixed once a type exists.' : 'snake_case, unique in this workspace.'}</p>
          </div>
        </div>

        {mode === 'edit' && (
          <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-code-xs leading-relaxed text-muted-foreground">
            Removing a field deletes it and its data from every record of this type. Changing a field’s key renames it — the data follows. Changing a field’s type rebuilds its index — existing values that don’t fit the new type may need fixing.
          </p>
        )}

        <div className="space-y-2">
          {draft.fields.map((f, i) => (
            <FieldRow key={i} field={f} error={errors.field[i]} onPatch={(p) => patchField(i, p)} onRemove={() => removeField(i)} />
          ))}
        </div>
        <Button size="sm" variant="outline" onClick={addField}>
          <Icon icon={Plus} size="xs" className="mr-1" /> Add field
        </Button>

        {errors.form.length > 0 && (
          <ul className="space-y-0.5 text-code-xs text-destructive">{errors.form.map((m) => <li key={m}>• {m}</li>)}</ul>
        )}
      </div>

      <DialogFooter>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} disabled={!valid || define.isPending || renaming}>
          {renaming ? 'Renaming…' : define.isPending ? 'Saving…' : mode === 'create' ? 'Create type' : 'Save changes'}
        </Button>
      </DialogFooter>
    </>
  )
}

function FieldRow({ field, error, onPatch, onRemove }: {
  field: DraftField; error?: string; onPatch: (p: Partial<DraftField>) => void; onRemove: () => void
}) {
  const promotable = isPromotable(field.type)
  const filterOnly = isFilterOnly(field.type) // §3.8 multi_select — filterable (GIN membership), never sortable
  // Switching to multi_select clears SORTABLE only (no scalar order); filterable stays legal (§3.8 GIN).
  const onType = (t: SemanticFieldType) => onPatch(
    t === 'relation' ? { type: t, sortable: false, filterable: false, relDirection: field.relDirection ?? 'out' }
      : t === 'rollup' ? { type: t, sortable: false, filterable: false, rollFn: field.rollFn || 'count' }
        : t === 'multi_select' ? { type: t, sortable: false }
          : { type: t })
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card/40 p-2.5">
      <div className="flex items-center gap-2">
        <Input aria-label="Field key" placeholder="field_key" value={field.key}
          onChange={(e) => onPatch({ key: e.target.value })} className="h-8 w-36 font-mono text-xs" />
        <Input aria-label="Field label" placeholder="Label" value={field.label} onChange={(e) => onPatch({ label: e.target.value })} className="h-8 flex-1" />
        <SimpleSelect aria-label="Field type" className="h-8 w-36" value={field.type} onValueChange={(t) => onType(t as SemanticFieldType)} options={FIELD_TYPE_OPTIONS} />
        <button type="button" aria-label="Remove field" onClick={onRemove}
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive">
          <X className="size-4" />
        </button>
      </div>
      {needsOptions(field.type) && (
        <Input aria-label="Options (comma-separated)" placeholder="e.g. low, medium, high" value={field.options}
          onChange={(e) => onPatch({ options: e.target.value })} className="h-8" />
      )}
      {field.type === 'relation' && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Input aria-label="Relation kind" placeholder="kind (e.g. works_at)" value={field.relKind ?? ''} onChange={(e) => onPatch({ relKind: e.target.value })} className="h-8 font-mono text-xs" />
          <Input aria-label="Target type" placeholder="target type (e.g. deal)" value={field.relTarget ?? ''} onChange={(e) => onPatch({ relTarget: e.target.value })} className="h-8 font-mono text-xs" />
          <SimpleSelect aria-label="Direction" className="h-8" value={field.relDirection ?? 'out'} onValueChange={(v) => onPatch({ relDirection: v as 'out' | 'in' })}
            options={[{ value: 'out', label: 'Outgoing (this → linked)' }, { value: 'in', label: 'Incoming (linked → this)' }]} />
        </div>
      )}
      {field.type === 'rollup' && (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input aria-label="Via relation field" placeholder="via relation field" value={field.rollVia ?? ''} onChange={(e) => onPatch({ rollVia: e.target.value })} className="h-8 font-mono text-xs" />
            <Input aria-label="Target field" placeholder="field to aggregate" value={field.rollField ?? ''} onChange={(e) => onPatch({ rollField: e.target.value })} className="h-8 font-mono text-xs" />
            <SimpleSelect aria-label="Function" className="h-8" value={field.rollFn || 'count'} onValueChange={(v) => onPatch({ rollFn: v as DraftField['rollFn'] })}
              options={[{ value: 'count', label: 'Count' }, { value: 'sum', label: 'Sum' }, { value: 'avg', label: 'Average' }, { value: 'min', label: 'Min' }, { value: 'max', label: 'Max' }]} />
          </div>
          {/* §3.3-filter — OPTIONAL: aggregate only matching linked records (e.g. stage is none of won, lost). */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Input aria-label="Filter field" placeholder="filter field (optional)" value={field.rollWhereField ?? ''} onChange={(e) => onPatch({ rollWhereField: e.target.value })} className="h-8 font-mono text-xs" />
            <SimpleSelect aria-label="Filter operator" className="h-8" value={field.rollWhereOp ?? 'eq'} onValueChange={(v) => onPatch({ rollWhereOp: v as DraftField['rollWhereOp'] })}
              options={ROLLUP_WHERE_OPTIONS.map((o) => ({ value: o.value, label: o.label }))} />
            <Input aria-label="Filter value" placeholder="value (comma-sep for any of / none of)" value={field.rollWhereValue ?? ''} onChange={(e) => onPatch({ rollWhereValue: e.target.value })} className="h-8 font-mono text-xs" />
          </div>
        </>
      )}
      {field.type === 'formula' && (
        <Input aria-label="Formula expression" placeholder='e.g. stage = "won" ? amount : 0  ·  lifetime_value * 1.1'
          value={field.formExpr ?? ''} onChange={(e) => onPatch({ formExpr: e.target.value })} className="h-8 font-mono text-xs" />
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-code-xs text-muted-foreground">
        <label className="flex items-center gap-1.5"><Switch checked={field.required} onCheckedChange={(v) => onPatch({ required: Boolean(v) })} aria-label="Required" /> Required</label>
        <label className={cn('flex items-center gap-1.5', !promotable && !filterOnly && 'opacity-40')}>
          <Switch checked={field.filterable} disabled={!promotable && !filterOnly} onCheckedChange={(v) => onPatch({ filterable: Boolean(v) })} aria-label="Filterable" /> Filterable
        </label>
        <label className={cn('flex items-center gap-1.5', !promotable && 'opacity-40')}>
          <Switch checked={field.sortable} disabled={!promotable} onCheckedChange={(v) => onPatch({ sortable: Boolean(v) })} aria-label="Sortable" /> Sortable
        </label>
      </div>
      {error && <p className="text-code-xs text-destructive">{error}</p>}
    </div>
  )
}
