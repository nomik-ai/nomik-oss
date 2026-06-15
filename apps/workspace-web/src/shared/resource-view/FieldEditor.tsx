// resource-view kit — the inline field EDITOR shell. One control per SemanticFieldType, seeded from / parsed
// back through the pure coerce.ts coercions. Self-contained: commit on Enter or blur, cancel on Escape, and
// stopPropagation on every key so a host DataGrid's roving-tabindex nav never fires while a cell is edited.
// A client-obvious parse error (NaN, bad date) keeps the editor open with an invalid ring; required/enum/
// range stay the server's job (surfaced as a save toast upstream).
//
// Generic counterpart to features/records/lib/fieldEditor.tsx's CellEditor — same proven shell, but it omits
// the records-only field types (relation/file are detail-panel-special; rollup/formula are read-only). Used
// by BOTH the kit's <ResourceTable> cells and its <ResourceDetailSheet> fields, so neither has to branch on type.
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Badge, Checkbox, cn, Input, Popover, PopoverContent, PopoverTrigger, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@nomik/ui'
import type { ResourceField } from './types'
import { fromEditorString, sameSelection, toEditorString, toSelectionArray } from './coerce'

export interface FieldEditorProps {
  field: ResourceField
  value: unknown
  onCommit: (value: unknown) => void
  onCancel: () => void
}

// Compact field skin sized to a grid row. The @nomik/ui Input / Select primitives already carry the
// border / fill / focus-ring tokens; this only tightens the height + padding so the editor sits flush
// inside a cell (T5 rule: never a native <select>/<input>).
const CELL_FIELD = 'h-7 w-full min-w-0 rounded-sm px-1.5 py-1 text-sm'
const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

export function FieldEditor({ field, value, onCommit, onCancel }: FieldEditorProps) {
  const [draft, setDraft] = useState(() => toEditorString(value, field.type))
  const [invalid, setInvalid] = useState(false)
  const ref = useRef<HTMLElement | null>(null)
  // The editor finalizes exactly once — guards the focus-restore→blur→re-commit loop and makes the
  // mount-focus idempotent under React StrictMode's mount→cleanup→mount double-invoke.
  const done = useRef(false)

  useLayoutEffect(() => {
    const el = ref.current
    if (!(el instanceof HTMLInputElement)) return
    el.focus()
    if (el.type === 'text') el.select()
  }, [])

  const finalize = (run: () => void) => {
    if (done.current) return
    done.current = true
    ref.current?.closest<HTMLElement>('[role="gridcell"]')?.focus() // resume keyboard nav at the cell (no-op off-grid)
    run()
  }
  const commit = (raw: string) => {
    const parsed = fromEditorString(raw, field.type)
    if (!parsed.ok) { setInvalid(true); return }
    finalize(() => onCommit(parsed.value))
  }
  const cancel = () => finalize(onCancel)

  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation()
    if (e.key === 'Enter') { e.preventDefault(); commit(draft) }
    else if (e.key === 'Escape') { e.preventDefault(); cancel() }
  }

  // single_select → the design-system Select (Radix popover). Opens on mount; picking commits; dismissing
  // any other way cancels. onValueChange fires BEFORE the close, and the `done` guard makes that commit win
  // over the trailing close→cancel.
  if (field.type === 'single_select') {
    return (
      <Select
        defaultOpen
        defaultValue={value != null && value !== '' ? String(value) : undefined}
        onValueChange={(v) => finalize(() => onCommit(v))}
        onOpenChange={(open) => { if (!open) setTimeout(cancel, 0) }}
      >
        <SelectTrigger
          ref={(el) => { ref.current = el }}
          className={cn(CELL_FIELD, 'cursor-pointer')}
          aria-label={`Edit ${field.label ?? field.key}`}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <SelectValue placeholder="—" />
        </SelectTrigger>
        <SelectContent>
          {(field.options ?? []).map((o) => <SelectItem key={o} value={o}>{cap(o)}</SelectItem>)}
        </SelectContent>
      </Select>
    )
  }

  if (field.type === 'multi_select') {
    return <MultiSelectEditor field={field} value={value} onCommit={onCommit} onCancel={onCancel} />
  }

  const inputType = field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime-local' : 'text'
  const numeric = field.type === 'number' || field.type === 'currency' || field.type === 'percent' || field.type === 'rating' || field.type === 'duration'

  return (
    <Input
      ref={(el) => { ref.current = el }}
      type={inputType}
      inputMode={numeric ? 'decimal' : undefined}
      variant={invalid ? 'error' : 'default'}
      className={cn(CELL_FIELD)}
      value={draft}
      aria-invalid={invalid || undefined}
      aria-label={`Edit ${field.label ?? field.key}`}
      onChange={(e) => { setDraft(e.target.value); if (invalid) setInvalid(false) }}
      onKeyDown={onKeyDown}
      onBlur={() => commit(draft)}
    />
  )
}

// multi_select chip editor — a checkable popover, Notion-style: each option toggles in/out; the popover
// STAYS open across toggles and commits the accumulated set on close (only if it changed), in the field's
// option order so the stored array is deterministic.
function MultiSelectEditor({ field, value, onCommit, onCancel }: FieldEditorProps) {
  const options = field.options ?? []
  const original = useMemo(() => toSelectionArray(value), [value])
  const [draft, setDraft] = useState<string[]>(original)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const done = useRef(false)

  const finalize = (commit: boolean) => {
    if (done.current) return
    done.current = true
    triggerRef.current?.closest<HTMLElement>('[role="gridcell"]')?.focus()
    if (commit) onCommit(options.filter((o) => draft.includes(o)))
    else onCancel()
  }
  const onClose = () => finalize(!sameSelection(draft, original))
  const toggle = (opt: string) => setDraft((d) => (d.includes(opt) ? d.filter((x) => x !== opt) : [...d, opt]))

  const selected = options.filter((o) => draft.includes(o))
  return (
    <Popover defaultOpen onOpenChange={(open) => { if (!open) onClose() }}>
      <PopoverTrigger
        ref={triggerRef}
        className={cn(CELL_FIELD, 'flex cursor-pointer items-center gap-1 overflow-hidden border border-input bg-background text-left')}
        aria-label={`Edit ${field.label ?? field.key}`}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {selected.length === 0 ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <span className="flex min-w-0 flex-nowrap items-center gap-1 overflow-hidden">
            {selected.map((o) => <Badge key={o} variant="secondary">{cap(o)}</Badge>)}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(18rem,80vw)] p-1"
        onKeyDown={(e) => e.stopPropagation()}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <div role="listbox" aria-multiselectable aria-label={field.label ?? field.key} className="max-h-64 overflow-y-auto">
          {options.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">No options defined.</p>
          ) : (
            options.map((o) => {
              const on = draft.includes(o)
              return (
                <button
                  key={o}
                  type="button"
                  role="option"
                  aria-selected={on}
                  onClick={() => toggle(o)}
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none"
                >
                  <Checkbox checked={on} tabIndex={-1} aria-hidden className="pointer-events-none" />
                  <span className="min-w-0 truncate">{cap(o)}</span>
                </button>
              )
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
