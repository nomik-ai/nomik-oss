import { Code, History, Play, Redo2, Save, Undo2 } from 'lucide-react'
import { Link } from 'react-router'
import { Button, Field, Input, Label, SimpleSelect, Spinner, Icon } from '@nomik/ui'
import type { Durability, TriggerKind, WorkflowSpec } from '../../api/types'

interface Props {
  workspaceId: string
  workflowId: string | null
  spec: WorkflowSpec
  onSpecChange: (next: WorkflowSpec) => void
  onSave: () => void
  saving: boolean
  canSave: boolean
  onRun?: () => void
  runDisabled?: boolean
  isNew: boolean
  onUndo?: () => void
  onRedo?: () => void
  canUndo?: boolean
  canRedo?: boolean
}

// long_running is supported (gap F): long duration-waits suspend durably
// (wake_at + scheduler re-dispatch) and survive a restart.
const DURABILITY_OPTIONS: { value: Durability; label: string }[] = [
  { value: 'standard', label: 'Standard (NATS + Postgres)' },
  { value: 'long_running', label: 'Long-running (durable waits)' },
]

const TRIGGER_OPTIONS: { value: TriggerKind; label: string }[] = [
  { value: 'manual', label: 'Manual' },
  { value: 'webhook', label: 'Webhook' },
  { value: 'schedule', label: 'Schedule' },
  { value: 'internal', label: 'Internal (NATS subject)' },
  { value: 'agent_invoked', label: 'Agent-invoked' },
]

export function DagToolbar({
  workspaceId, workflowId, spec, onSpecChange, onSave, saving, canSave, onRun, runDisabled, isNew,
  onUndo, onRedo, canUndo, canRedo,
}: Props) {
  return (
    <div className="border-b border-border bg-card/40 px-4 py-3">
      <div className="flex items-end gap-3">
        {/* Metadata fields in a SINGLE-ROW grid (equal fractional columns) so they always
            stay one row tall — that keeps the bottom edge of the inputs aligned with the
            action buttons on the right (items-end). A multi-row 2×2 would drop the buttons
            to the second row's baseline. Fields shrink (min-w-0); the action group is
            shrink-0 and never wraps below. Every control is `w-full`. */}
        <div className="grid min-w-0 flex-1 grid-flow-col auto-cols-fr gap-3">
          <Field>
            <Label htmlFor="wf-name">Name</Label>
            <Input
              id="wf-name"
              value={spec.name}
              onChange={(e) => onSpecChange({ ...spec, name: e.target.value })}
              placeholder="What this workflow does"
            />
          </Field>

          <Field>
            <Label htmlFor="wf-id">Workflow id</Label>
            <Input
              id="wf-id"
              value={spec.id}
              onChange={(e) => onSpecChange({ ...spec, id: e.target.value })}
              placeholder="wf_my_workflow"
              disabled={!isNew}
            />
          </Field>

          <Field>
            <Label htmlFor="wf-durability">Durability</Label>
            <SimpleSelect
              id="wf-durability"
              value={spec.durability}
              onValueChange={(value) => onSpecChange({ ...spec, durability: value as Durability })}
              options={DURABILITY_OPTIONS}
            />
          </Field>

          <Field>
            <Label htmlFor="wf-trigger">Trigger</Label>
            <SimpleSelect
              id="wf-trigger"
              value={spec.trigger.kind as TriggerKind}
              onValueChange={(value) =>
                onSpecChange({ ...spec, trigger: { ...spec.trigger, kind: value as TriggerKind } })
              }
              options={TRIGGER_OPTIONS}
            />
          </Field>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Undo / Redo — icon-only with title for the shortcut hint. The
              save button next to them already says "Save"; this stays icon-
              only to keep the toolbar from getting noisy. */}
          {onUndo ? (
            <Button
              variant="ghost"
              size="icon"
              onClick={onUndo}
              disabled={!canUndo}
              title="Undo (Cmd+Z)"
              aria-label="Undo"
            >
              <Icon icon={Undo2} size="sm" />
            </Button>
          ) : null}
          {onRedo ? (
            <Button
              variant="ghost"
              size="icon"
              onClick={onRedo}
              disabled={!canRedo}
              title="Redo (Cmd+Shift+Z)"
              aria-label="Redo"
            >
              <Icon icon={Redo2} size="sm" />
            </Button>
          ) : null}
          {!isNew && workflowId ? (
            <Button asChild variant="outline" size="sm" className="gap-1.5">
              <Link to={`/workspaces/${workspaceId}/workflows/${workflowId}/versions`}>
                <Icon icon={History} />
                Versions
              </Link>
            </Button>
          ) : null}
          {!isNew && workflowId ? (
            <Button asChild variant="outline" size="sm" className="gap-1.5">
              <Link to={`/workspaces/${workspaceId}/workflows/${workflowId}/yaml`}>
                <Icon icon={Code} />
                YAML
              </Link>
            </Button>
          ) : null}
          {!isNew && onRun ? (
            <Button variant="outline" size="sm" className="gap-1.5" onClick={onRun} disabled={runDisabled}>
              <Icon icon={Play} />
              Run now
            </Button>
          ) : null}
          <Button onClick={onSave} disabled={saving || !canSave} size="sm" className="gap-1.5">
            {saving ? <Spinner size="sm" /> : <Icon icon={Save} />}
            Save
          </Button>
        </div>
      </div>

      <Field className="mt-3">
        <Label htmlFor="wf-description" className="text-xs">Description</Label>
        <Input
          id="wf-description"
          value={spec.description ?? ''}
          onChange={(e) => onSpecChange({ ...spec, description: e.target.value })}
          placeholder="What this workflow accomplishes (humans + agents read this)"
        />
      </Field>
    </div>
  )
}
