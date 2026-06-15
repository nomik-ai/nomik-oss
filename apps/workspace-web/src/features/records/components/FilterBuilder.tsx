// next-UX records-plane R1/R3 §4 — the advanced filter builder. A popover of {field · operator · value}
// rows combined by an All/Any (AND/OR) match. The field + operator dropdowns are sourced from the type's
// registered, PROMOTED fields and the per-type operator vocabulary (../lib/filterOps) — never free-text
// paths — so every filter compiles to the engine's allowlisted keyset WHERE (RECORDS-SEARCH-FILTER-SPEC.md).
// Edits are live (no Apply); the surface sends only COMPLETE rows, so a half-typed filter never resets the grid.
import { useMemo } from 'react'
import { Filter, Plus, X } from 'lucide-react'
import { Badge, Button, Icon, Input, Popover, PopoverContent, PopoverTrigger, SimpleSelect } from '@nomik/ui'
import { defaultOp, isCompleteFilter, isValueless, opLabel, operatorsForField, valueControl, type FilterOp } from '../lib/filterOps'
import type { FilterMatch, RecordFilter } from '../lib/viewConfig'
import type { FieldDef } from '../api/types'

const cap = (s: string): string => (s.length ? s.charAt(0).toUpperCase() + s.slice(1) : s)

export function FilterBuilder({ fields, filters, match, onChange }: {
  fields: FieldDef[]                                               // the type's filterable fields
  filters: RecordFilter[]
  match: FilterMatch
  onChange: (filters: RecordFilter[], match: FilterMatch) => void
}) {
  const byKey = useMemo(() => new Map(fields.map((f) => [f.key, f])), [fields])
  const fieldOptions = useMemo(() => fields.map((f) => ({ value: f.key, label: f.label ?? f.key })), [fields])
  const activeCount = useMemo(() => filters.filter(isCompleteFilter).length, [filters])

  const setFilters = (next: RecordFilter[]) => onChange(next, match)
  const patch = (i: number, p: Partial<RecordFilter>) => setFilters(filters.map((f, idx) => (idx === i ? { ...f, ...p } : f)))
  const remove = (i: number) => setFilters(filters.filter((_, idx) => idx !== i))
  const add = () => {
    const first = fields[0]
    if (first) setFilters([...filters, { field: first.key, op: defaultOp(first.type) }])
  }
  // Changing the field resets the op (to the new type's default) + clears the value; changing to a
  // valueless op drops the value so we never carry a stale value into an IS [NOT] NULL predicate.
  const onField = (i: number, key: string) => { const fd = byKey.get(key); patch(i, { field: key, op: fd ? defaultOp(fd.type) : 'eq', value: undefined }) }
  const onOp = (i: number, op: FilterOp) => patch(i, isValueless(op) ? { op, value: undefined } : { op })

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button size="sm" variant={activeCount ? 'secondary' : 'outline'} className="h-8" aria-label="Filter records">
          <Icon icon={Filter} size="xs" className="mr-1" /> Filter
          {activeCount > 0 && <Badge size="xs" variant="secondary" className="ml-1.5">{activeCount}</Badge>}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[min(92vw,32rem)] space-y-2 p-3">
        {filters.length === 0 ? (
          <p className="px-0.5 py-1 text-sm text-muted-foreground">No filters yet — add one to narrow this view.</p>
        ) : (
          <>
            {filters.length >= 2 && (
              <div className="flex items-center gap-2 px-0.5 text-sm text-muted-foreground">
                <span>Match</span>
                <SimpleSelect aria-label="Match filters" className="h-7 w-28" value={match}
                  onValueChange={(m) => onChange(filters, m as FilterMatch)}
                  options={[{ value: 'all', label: 'All (AND)' }, { value: 'any', label: 'Any (OR)' }]} />
                <span>of the rules:</span>
              </div>
            )}
            <ul className="space-y-1.5">
              {filters.map((f, i) => {
                const fd = byKey.get(f.field)
                const ops = operatorsForField(fd?.type ?? 'text')
                const vc = fd ? valueControl(fd, f.op) : (isValueless(f.op) ? 'none' : 'text')
                return (
                  <li key={i} className="flex items-center gap-1.5">
                    <SimpleSelect aria-label="Field" className="h-8 flex-1" value={f.field} onValueChange={(k) => onField(i, k)}
                      placeholder="Field" options={fieldOptions} />
                    <SimpleSelect aria-label="Condition" className="h-8 w-32" value={f.op} onValueChange={(op) => onOp(i, op as FilterOp)}
                      options={ops.map((op) => ({ value: op, label: opLabel(op, fd?.type ?? 'text') }))} />
                    <ValueInput field={fd} value={f.value} control={vc} onValue={(v) => patch(i, { value: v })} />
                    <button type="button" aria-label="Remove filter" onClick={() => remove(i)}
                      className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive">
                      <X className="size-4" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </>
        )}
        <div className="flex items-center justify-between pt-1">
          <Button size="xs" variant="ghost" onClick={add} disabled={fields.length === 0}>
            <Icon icon={Plus} size="xs" className="mr-1" /> Add filter
          </Button>
          {activeCount > 0 && (
            <Button size="xs" variant="ghost" onClick={() => onChange([], match)}>Clear all</Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

// The value control for one row — adapts to the field type (select / yes-no / date / number / text);
// valueless ops render nothing. Stored as a string for everything except checkbox (boolean) — the engine
// casts the string to the column's pg type.
function ValueInput({ field, value, control, onValue }: {
  field: FieldDef | undefined
  value: string | number | boolean | undefined
  control: ReturnType<typeof valueControl>
  onValue: (v: string | boolean) => void
}) {
  if (control === 'none') return null
  if (control === 'select') {
    const opts = (field?.options ?? []).map((o) => ({ value: o, label: cap(o) }))
    return (
      <SimpleSelect aria-label="Value" className="h-8 w-36" value={value == null ? '' : String(value)} onValueChange={onValue}
        placeholder="Value" options={opts} />
    )
  }
  if (control === 'checkbox') {
    return (
      <SimpleSelect aria-label="Value" className="h-8 w-28"
        value={value === true ? 'true' : value === false ? 'false' : ''} onValueChange={(v) => onValue(v === 'true')}
        placeholder="—" options={[{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]} />
    )
  }
  const type = control === 'number' ? 'number' : control === 'date' ? 'date' : control === 'datetime' ? 'datetime-local' : 'text'
  return (
    <Input aria-label="Value" type={type} className="h-8 w-36" placeholder="Value…"
      value={value == null ? '' : String(value)} onChange={(e) => onValue(e.target.value)} />
  )
}
