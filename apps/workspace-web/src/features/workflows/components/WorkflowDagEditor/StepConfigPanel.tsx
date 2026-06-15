import { useEffect, useMemo, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { Icon, Button, Field, Input, Label, SimpleSelect, Textarea, LoadingState } from '@nomik/ui'
import type { StepBase, WorkflowSpec } from '../../api/types'
import { useConnectorActions, useConnectorCatalog } from '../../hooks/useConnectorActions'
import { useStepKindSchemas } from '../../hooks/useStepKindSchemas'
import { isObjectSchema, type JsonSchema7ObjectType } from '../../api/jsonSchemaTypes'
import { STEP_KIND_META } from './stepIconography'
import { JsonSchemaForm } from './JsonSchemaForm'

interface Props {
  step: StepBase | null
  /** When the user has multi-selected, the editor passes the count here and
   *  step=null. We render a summary panel with a bulk Delete button instead
   *  of the per-kind config form (the form would be ambiguous across
   *  heterogeneous steps). */
  multiCount?: number
  /** Workspace + spec context for connector lookups + variable picker.
   *  Optional so this component can still render in test harnesses without
   *  fetching connector data. */
  workspaceId?: string
  spec?: WorkflowSpec
  onChange: (next: StepBase) => void
  onDelete: () => void
}

const ON_ERROR_OPTIONS = [
  { value: 'fail', label: 'fail (default)' },
  { value: 'continue', label: 'continue' },
  { value: 'retry', label: 'retry' },
  { value: 'gate', label: 'gate (escalate)' },
  { value: 'rollback', label: 'rollback' },
]

// Right rail — common fields up top, raw JSON editor for the kind-specific
// shape. Keeps the form lean (no per-kind hand-rolled UIs) while staying
// type-safe at the server (Zod parses on save).
export function StepConfigPanel({ step, multiCount, workspaceId, spec, onChange, onDelete }: Props) {
  if (multiCount && multiCount > 1) {
    return (
      <aside className="w-[22rem] shrink-0 overflow-y-auto border-l border-border bg-card/40 p-4">
        <div className="text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Multi-select
        </div>
        <div className="mt-1 text-sm">
          <span className="font-medium">{multiCount} steps selected</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          The per-step form is hidden when more than one step is selected. Use
          Delete / Backspace (or the button below) to remove all of them in
          one undoable action.
        </p>
        <Button
          variant="destructive"
          size="sm"
          className="mt-4 gap-1.5"
          onClick={onDelete}
        >
          <Icon icon={Trash2} size="sm" />
          Remove {multiCount} steps
        </Button>
      </aside>
    )
  }

  if (!step) {
    return (
      <aside className="w-[22rem] shrink-0 overflow-y-auto border-l border-border bg-card/40 p-4 text-sm text-muted-foreground">
        Select a step to configure it.
      </aside>
    )
  }

  const meta = STEP_KIND_META[step.kind]

  return (
    <aside className="w-[22rem] shrink-0 overflow-y-auto border-l border-border bg-card/40">
      <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {meta.label}
          </div>
          <div className="mt-0.5 text-sm font-medium truncate">{step.name || step.id}</div>
        </div>
        <Button variant="ghost" size="icon" onClick={onDelete} aria-label="Remove step">
          <Icon icon={Trash2} size="sm" className="text-destructive" />
        </Button>
      </div>

      <div className="space-y-4 p-4">
        <Field>
          <Label htmlFor="step-id">Step id</Label>
          <Input
            id="step-id"
            value={step.id}
            onChange={(e) => onChange({ ...step, id: e.target.value })}
            placeholder="snake_case identifier"
          />
        </Field>

        <Field>
          <Label htmlFor="step-name">Display name</Label>
          <Input
            id="step-name"
            value={step.name ?? ''}
            onChange={(e) => onChange({ ...step, name: e.target.value })}
            placeholder="What humans see"
          />
        </Field>

        <Field>
          <Label htmlFor="step-when">Guard expression (when)</Label>
          <Input
            id="step-when"
            value={step.when ?? ''}
            onChange={(e) => onChange({ ...step, when: e.target.value || undefined })}
            placeholder="JSONata — leave blank to always run"
          />
        </Field>

        <Field>
          <Label htmlFor="step-on-error">on_error</Label>
          <SimpleSelect
            id="step-on-error"
            value={step.on_error ?? 'fail'}
            onValueChange={(value) => onChange({ ...step, on_error: value as StepBase['on_error'] })}
            options={ON_ERROR_OPTIONS}
          />
        </Field>

        <Field>
          <Label htmlFor="step-timeout">timeout (duration)</Label>
          <Input
            id="step-timeout"
            value={step.timeout ?? ''}
            onChange={(e) => onChange({ ...step, timeout: e.target.value || undefined })}
            placeholder="e.g. 30s, 5m, 1h"
          />
        </Field>

        {/* Per-kind body editor.
            • connector_action → dedicated picker (connector dropdown →
              action dropdown → auto-form from the catalog).
            • other 9 kinds    → auto-form from the static step-kinds schema
              catalog (the canonical Zod schemas converted to JSON Schema 7
              server-side). The form falls back to the JSON textarea only
              when the schema lookup hasn't resolved yet (initial fetch,
              offline, or when the kind isn't in the catalog). */}
        {step.kind === 'connector_action' && workspaceId ? (
          <ConnectorActionFields
            step={step}
            spec={spec}
            workspaceId={workspaceId}
            onChange={onChange}
          />
        ) : workspaceId ? (
          <StepKindBodyEditor
            step={step}
            spec={spec}
            workspaceId={workspaceId}
            onChange={onChange}
          />
        ) : (
          <StepKindJsonEditor step={step} onChange={onChange} />
        )}
      </div>
    </aside>
  )
}

// Connector action form. Connector dropdown -> action dropdown -> auto-form
// from the action's input JSON Schema. Inputs that are strings get a
// VariableMenu inline so the user can drop ${steps.x.output} without typing.
function ConnectorActionFields({
  step,
  spec,
  workspaceId,
  onChange,
}: {
  step: StepBase
  spec?: WorkflowSpec
  workspaceId: string
  onChange: (next: StepBase) => void
}) {
  const { data: catalog } = useConnectorCatalog(workspaceId)
  const currentKind = (step['connector'] as string | undefined) ?? ''
  const currentAction = (step['action'] as string | undefined) ?? ''
  const { data: actions, isLoading: loadingActions } = useConnectorActions(workspaceId, currentKind || null)

  const kindOptions = useMemo(() => (catalog ?? []).map((c) => ({ value: c.kind, label: c.displayName })), [catalog])
  const actionOptions = useMemo(
    () => (actions?.actions ?? []).map((a) => ({ value: a.name, label: a.name })),
    [actions],
  )
  const activeAction = useMemo(
    () => actions?.actions.find((a) => a.name === currentAction) ?? null,
    [actions, currentAction],
  )

  return (
    <>
      <Field>
        <Label htmlFor="step-connector">Connector</Label>
        <SimpleSelect
          id="step-connector"
          value={currentKind}
          onValueChange={(value) =>
            onChange({ ...step, connector: value, action: '', inputs: {} } as StepBase)
          }
          options={kindOptions}
          placeholder={kindOptions.length > 0 ? 'Select a connector' : 'Loading…'}
          disabled={kindOptions.length === 0}
        />
      </Field>

      <Field>
        <Label htmlFor="step-action">Action</Label>
        <SimpleSelect
          id="step-action"
          value={currentAction}
          onValueChange={(value) => onChange({ ...step, action: value, inputs: {} } as StepBase)}
          options={actionOptions}
          placeholder={loadingActions ? 'Loading…' : currentKind ? (actionOptions.length > 0 ? 'Select an action' : 'No actions') : 'Pick a connector first'}
          disabled={actionOptions.length === 0}
        />
        {activeAction?.description ? (
          <p className="mt-1 text-label-xs leading-snug text-muted-foreground">{activeAction.description}</p>
        ) : null}
      </Field>

      {loadingActions ? (
        <LoadingState label="Loading actions…" />
      ) : activeAction && isObjectSchema(activeAction.inputSchema) ? (
        <div>
          <div className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Inputs
          </div>
          <JsonSchemaForm
            schema={activeAction.inputSchema}
            value={((step['inputs'] as Record<string, unknown> | undefined) ?? {})}
            onChange={(next) => onChange({ ...step, inputs: next } as StepBase)}
            spec={spec}
            currentStepId={step.id}
          />
        </div>
      ) : null}
    </>
  )
}

// Auto-form for every step kind except connector_action — driven by the
// server's step-kinds/schemas catalog (Zod schemas → JSON Schema 7, common
// base fields stripped). Falls back to the JSON textarea only when the
// catalog hasn't resolved or the kind isn't represented (e.g. parallel's
// recursive children inline to an empty object at the recursion break).
function StepKindBodyEditor({
  step,
  spec,
  workspaceId,
  onChange,
}: {
  step: StepBase
  spec?: WorkflowSpec
  workspaceId: string
  onChange: (next: StepBase) => void
}) {
  const { data: byKind, isLoading } = useStepKindSchemas(workspaceId)
  const schema: JsonSchema7ObjectType | undefined = byKind?.[step.kind]
  const usableSchema = useMemo(() => {
    if (!schema) return null
    const propertyCount = Object.keys(schema.properties ?? {}).length
    return propertyCount > 0 ? schema : null
  }, [schema])

  if (isLoading) {
    return <LoadingState label="Loading schema…" />
  }

  if (!usableSchema) {
    // Kind has no extra fields beyond the common ones (today: none — every
    // kind has at least one body field) OR the catalog isn't reachable.
    // Fall back to the JSON textarea so authoring still works.
    return <StepKindJsonEditor step={step} onChange={onChange} />
  }

  return (
    <div>
      <div className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {step.kind} fields
      </div>
      <JsonSchemaForm
        schema={usableSchema}
        value={stripCommonFields(step)}
        onChange={(nextBody) => onChange(mergeBody(step, nextBody))}
        spec={spec}
        currentStepId={step.id}
      />
    </div>
  )
}

const STEP_BASE_KEYS: Array<keyof StepBase> = [
  'id', 'kind', 'name', 'when', 'on_error', 'retry', 'timeout', 'cost_budget_usd_cents',
  // saga rollback — a common StepBase field (authored via YAML), not part of any
  // kind's body form; kept out of the kind-specific split (matches the server's
  // step-kind schema, which strips it too).
  'compensate',
]

function stripCommonFields(step: StepBase): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(step)) {
    if (!(STEP_BASE_KEYS as string[]).includes(k)) out[k] = v
  }
  return out
}

function mergeBody(step: StepBase, body: Record<string, unknown>): StepBase {
  return {
    id: step.id,
    kind: step.kind,
    name: step.name,
    when: step.when,
    on_error: step.on_error,
    retry: step.retry,
    timeout: step.timeout,
    cost_budget_usd_cents: step.cost_budget_usd_cents,
    ...body,
  } as StepBase
}

// Strips the common fields and exposes the rest as JSON — the kind-specific
// fields live here. On every edit we merge back into the step so common
// fields above stay reactive.
function StepKindJsonEditor({ step, onChange }: { step: StepBase; onChange: (next: StepBase) => void }) {
  const kindBody = useMemo(() => {
    const {
      id: _id,
      kind: _kind,
      name: _name,
      when: _when,
      on_error: _onError,
      retry: _retry,
      timeout: _timeout,
      cost_budget_usd_cents: _budget,
      ...rest
    } = step
    return rest
  }, [step])

  const [text, setText] = useState(() => safeStringify(kindBody))
  const [error, setError] = useState<string | null>(null)

  // Re-seed the textarea when switching to a different step (id change) but
  // NOT on every parent edit, so the user's mid-typing JSON isn't blown away.
  // Body reads `kindBody` live via a ref so the deps array can list only the
  // structural identifiers — the captured ref snapshot at re-seed time IS the
  // current body, exactly what we want.
  const kindBodyRef = useRef(kindBody)
  kindBodyRef.current = kindBody
  useEffect(() => {
    setText(safeStringify(kindBodyRef.current))
    setError(null)
  }, [step.id, step.kind])

  return (
    <Field>
      <Label htmlFor="step-kind-json">{step.kind} fields (JSON)</Label>
      <Textarea
        id="step-kind-json"
        value={text}
        rows={10}
        spellCheck={false}
        className="font-mono text-xs"
        onChange={(e) => {
          const next = e.target.value
          setText(next)
          try {
            const parsed = JSON.parse(next)
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
              setError('Must be a JSON object.')
              return
            }
            setError(null)
            onChange({
              id: step.id,
              kind: step.kind,
              name: step.name,
              when: step.when,
              on_error: step.on_error,
              retry: step.retry,
              timeout: step.timeout,
              cost_budget_usd_cents: step.cost_budget_usd_cents,
              ...(parsed as Record<string, unknown>),
            } as StepBase)
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Invalid JSON')
          }
        }}
      />
      {error ? (
        <p className="mt-1 text-xs text-destructive">{error}</p>
      ) : (
        <p className="mt-1 text-xs text-muted-foreground">
          Kind-specific fields. Switch to YAML view for a richer editor with lint feedback.
        </p>
      )}
    </Field>
  )
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return '{}'
  }
}
