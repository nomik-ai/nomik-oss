// Form renderer that walks a JSON Schema 7 tree and produces @nomik/ui
// primitives per leaf. Supports objects + primitives + enums + arrays.
// Anything outside that subset (oneOf, allOf, complex $refs) renders as a
// raw JSON textarea so the user can still author it.
//
// Designed for the connector-action inputs catalog endpoint — sufficient
// for ~90% of action schemas. Power users fall back to YAML for the rest.

import { useMemo, useRef } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button, Field, Input, Label, SimpleSelect, Textarea, Icon } from '@nomik/ui'
import type {
  JsonSchema7ObjectType,
  JsonSchema7Type,
} from '../../api/jsonSchemaTypes'
import { isArraySchema, isObjectSchema, isPrimitiveSchema } from '../../api/jsonSchemaTypes'
import type { WorkflowSpec } from '../../api/types'
import { VariableMenu } from './VariableMenu'

interface Props {
  schema: JsonSchema7ObjectType
  value: Record<string, unknown>
  onChange: (next: Record<string, unknown>) => void
  /** Workflow context — powers the VariableMenu's "insert ${steps.x.y}" UI.
   *  When omitted, the menu is hidden. */
  spec?: WorkflowSpec
  currentStepId?: string | null
}

export function JsonSchemaForm({ schema, value, onChange, spec, currentStepId }: Props) {
  const properties = schema.properties ?? {}
  const required = new Set(schema.required ?? [])

  const setField = (key: string, next: unknown) => {
    // Drop the key entirely when the value is undefined so we don't bloat
    // the spec with explicit nulls.
    if (next === undefined) {
      const { [key]: _drop, ...rest } = value
      onChange(rest)
      return
    }
    onChange({ ...value, [key]: next })
  }

  const keys = Object.keys(properties)
  if (keys.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        This action takes no inputs.
      </p>
    )
  }

  return (
    <div className="space-y-3">
      {keys.map((key) => (
        <SchemaField
          key={key}
          name={key}
          schema={properties[key]}
          value={value[key]}
          required={required.has(key)}
          onChange={(next) => setField(key, next)}
          spec={spec}
          currentStepId={currentStepId}
        />
      ))}
    </div>
  )
}

interface FieldProps {
  name: string
  schema: JsonSchema7Type
  value: unknown
  required: boolean
  onChange: (next: unknown) => void
  spec?: WorkflowSpec
  currentStepId?: string | null
}

function SchemaField({ name, schema, value, required, onChange, spec, currentStepId }: FieldProps) {
  const label = useMemo(() => formatLabel(name), [name])
  const description = (schema as { description?: string }).description
  const id = `field-${name}`

  // Enum → SimpleSelect (only meaningful for primitives)
  if (isPrimitiveSchema(schema) && schema.enum && schema.enum.length > 0) {
    const options = schema.enum.map((v) => ({ value: String(v), label: String(v) }))
    if (!required) options.unshift({ value: '', label: '— none —' })
    const current = value == null ? '' : String(value)
    return (
      <Field>
        <FieldLabel id={id} label={label} required={required} />
        <SimpleSelect
          id={id}
          value={current}
          onValueChange={(next) => {
            if (next === '') onChange(undefined)
            else if (schema.type === 'integer' || schema.type === 'number') onChange(Number(next))
            else if (schema.type === 'boolean') onChange(next === 'true')
            else onChange(next)
          }}
          options={options}
        />
        {description ? <p className="text-label-xs text-muted-foreground">{description}</p> : null}
      </Field>
    )
  }

  if (isPrimitiveSchema(schema)) {
    if (schema.type === 'boolean') {
      // Render booleans as a SimpleSelect rather than a checkbox so the
      // tri-state (unset | true | false) is visible when not required.
      const opts = [
        ...(required ? [] : [{ value: '', label: '— unset —' }]),
        { value: 'true', label: 'true' },
        { value: 'false', label: 'false' },
      ]
      const current = value == null ? '' : String(value)
      return (
        <Field>
          <FieldLabel id={id} label={label} required={required} />
          <SimpleSelect
            id={id}
            value={current}
            onValueChange={(next) => onChange(next === '' ? undefined : next === 'true')}
            options={opts}
          />
          {description ? <p className="text-label-xs text-muted-foreground">{description}</p> : null}
        </Field>
      )
    }

    // String / number / integer → factored out so the VariableMenu can
    // splice its token at the input's cursor position instead of appending
    // to the end (the old behaviour ate authoring work for multi-template
    // strings like `${inputs.a}/<x>/${steps.b.output}` because every insert
    // landed past the manually-typed slash).
    return (
      <StringPrimitiveField
        id={id}
        label={label}
        required={required}
        description={description}
        schema={schema}
        value={value}
        onChange={onChange}
        spec={spec}
        currentStepId={currentStepId}
      />
    )
  }

  if (isArraySchema(schema)) {
    const arr = Array.isArray(value) ? value : []
    const itemSchema = schema.items
    return (
      <Field>
        <FieldLabel id={id} label={label} required={required} />
        <div className="space-y-2 rounded-md border border-border bg-background/40 p-2">
          {arr.length === 0 ? (
            <p className="text-label-xs text-muted-foreground">No items.</p>
          ) : arr.map((item, idx) => (
            <div key={idx} className="flex items-start gap-2">
              <div className="flex-1">
                <SchemaField
                  name={`${name}[${idx}]`}
                  schema={itemSchema ?? { type: 'string' }}
                  value={item}
                  required={false}
                  onChange={(next) => {
                    const copy = [...arr]
                    if (next === undefined) copy.splice(idx, 1)
                    else copy[idx] = next
                    onChange(copy.length === 0 && !required ? undefined : copy)
                  }}
                  spec={spec}
                  currentStepId={currentStepId}
                />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => {
                  const copy = [...arr]
                  copy.splice(idx, 1)
                  onChange(copy.length === 0 && !required ? undefined : copy)
                }}
                aria-label="Remove item"
              >
                <Trash2 className="h-3.5 w-3.5 text-destructive" />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={() => onChange([...arr, defaultFor(itemSchema)])}
          >
            <Icon icon={Plus} size="sm" />
            Add item
          </Button>
        </div>
        {description ? <p className="text-label-xs text-muted-foreground">{description}</p> : null}
      </Field>
    )
  }

  if (isObjectSchema(schema)) {
    // Nested object — recurse. The recursive props pattern is intentional;
    // 99% of action schemas are 1-2 levels deep, no perf concern.
    const sub = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
    return (
      <Field>
        <FieldLabel id={id} label={label} required={required} />
        <div className="space-y-3 rounded-md border border-border bg-background/40 p-3">
          <JsonSchemaForm
            schema={schema}
            value={sub}
            onChange={(next) => onChange(Object.keys(next).length === 0 && !required ? undefined : next)}
            spec={spec}
            currentStepId={currentStepId}
          />
        </div>
        {description ? <p className="text-label-xs text-muted-foreground">{description}</p> : null}
      </Field>
    )
  }

  // Anything else → raw JSON textarea. Belt-and-braces fallback so users
  // can still author fields whose schema we can't render natively.
  return (
    <Field>
      <FieldLabel id={id} label={label} required={required} />
      <Textarea
        id={id}
        rows={3}
        spellCheck={false}
        className="font-mono text-xs"
        value={value == null ? '' : JSON.stringify(value, null, 2)}
        onChange={(e) => {
          const raw = (e.target as HTMLTextAreaElement).value
          if (raw === '') { onChange(undefined); return }
          try { onChange(JSON.parse(raw)) } catch { /* keep typing — only commits on valid JSON */ }
        }}
      />
      <p className="text-label-xs text-muted-foreground">
        JSON (schema variant not natively rendered).
      </p>
    </Field>
  )
}

function FieldLabel({ id, label, required }: { id: string; label: string; required: boolean }) {
  return (
    <Label htmlFor={id}>
      {label}
      {required ? <span className="ml-0.5 text-destructive">*</span> : null}
    </Label>
  )
}

function formatLabel(name: string): string {
  // snake_case -> Title Case for display; keeps the API key untouched.
  return name
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
}

/** String / number / integer leaf with cursor-aware ${variable} insertion.
 *  Tracks selectionStart/End on focus + selection events so the
 *  VariableMenu can splice its token where the caret was (or where the
 *  selection covers) instead of appending past whatever the user typed. */
function StringPrimitiveField({
  id,
  label,
  required,
  description,
  schema,
  value,
  onChange,
  spec,
  currentStepId,
}: {
  id: string
  label: string
  required: boolean
  description?: string
  schema: { type?: string; format?: string; maxLength?: number }
  value: unknown
  onChange: (next: unknown) => void
  spec?: WorkflowSpec
  currentStepId?: string | null
}) {
  const isMultiline = (schema.maxLength ?? 0) > 200
  const InputComponent = isMultiline ? Textarea : Input
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)
  // Cursor position last captured from the input. When the popover opens,
  // the input loses focus so we'd otherwise read the cursor as 0; capturing
  // on focus/select keeps the right anchor available at click time.
  const cursorRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 })
  const captureCursor = () => {
    const el = inputRef.current
    if (!el) return
    cursorRef.current = {
      start: el.selectionStart ?? 0,
      end: el.selectionEnd ?? 0,
    }
  }
  const handleInsert = (token: string) => {
    const current = (value as string | undefined) ?? ''
    const { start, end } = cursorRef.current
    const safeStart = Math.min(Math.max(0, start), current.length)
    const safeEnd = Math.min(Math.max(safeStart, end), current.length)
    const next = current.slice(0, safeStart) + token + current.slice(safeEnd)
    onChange(next)
    // Restore focus + place the caret immediately after the inserted token.
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      const caret = safeStart + token.length
      el.setSelectionRange(caret, caret)
      cursorRef.current = { start: caret, end: caret }
    })
  }
  return (
    <Field>
      <div className="flex items-center justify-between">
        <FieldLabel id={id} label={label} required={required} />
        {spec && schema.type === 'string' ? (
          <VariableMenu
            spec={spec}
            currentStepId={currentStepId ?? null}
            onInsert={handleInsert}
          />
        ) : null}
      </div>
      <InputComponent
        id={id}
        ref={inputRef as never}
        value={value == null ? '' : String(value)}
        rows={isMultiline ? 4 : undefined}
        placeholder={schema.format || (schema.type === 'string' ? '' : schema.type)}
        onFocus={captureCursor}
        onSelect={captureCursor}
        onKeyUp={captureCursor}
        onMouseUp={captureCursor}
        onChange={(e) => {
          const raw = (e.target as HTMLInputElement | HTMLTextAreaElement).value
          if (raw === '') {
            onChange(undefined)
            return
          }
          if (schema.type === 'integer') onChange(Number.parseInt(raw, 10))
          else if (schema.type === 'number') onChange(Number.parseFloat(raw))
          else onChange(raw)
        }}
      />
      {description ? <p className="text-label-xs text-muted-foreground">{description}</p> : null}
    </Field>
  )
}

function defaultFor(schema: JsonSchema7Type | undefined): unknown {
  if (!schema) return ''
  if (isPrimitiveSchema(schema)) {
    if (schema.type === 'string') return ''
    if (schema.type === 'integer' || schema.type === 'number') return 0
    if (schema.type === 'boolean') return false
  }
  if (isObjectSchema(schema)) return {}
  if (isArraySchema(schema)) return []
  return ''
}
