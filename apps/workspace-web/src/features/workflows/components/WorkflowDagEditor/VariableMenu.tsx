// Tiny dropdown that lists "insertable" variable paths the user can drop
// into a string input. Sources:
//   - inputs.* — from spec.inputs
//   - steps.<earlierStepId>.output — for every step that appears BEFORE
//     the currently-selected one in the array (steps can't reference
//     themselves or later steps)
//   - steps.<earlierStepId>.outcome / .payload / .decision — kind-specific
//     fields the runner exposes per StepResult shape
//
// Inserts as the canonical ${...} template syntax the runner evaluates.

import { useMemo, useState } from 'react'
import { Plus, Variable } from 'lucide-react'
import { Button, Popover, PopoverContent, PopoverTrigger, Icon } from '@nomik/ui'
import type { StepBase, WorkflowSpec } from '../../api/types'

interface Props {
  spec: WorkflowSpec
  /** The step the variable will be inserted INTO — used to filter the
   *  "earlier than me" list. Passing null = treat all steps as eligible
   *  (e.g. top-level outputs map). */
  currentStepId: string | null
  onInsert: (token: string) => void
}

interface Insertable {
  group: string
  token: string
  label: string
  description?: string
}

export function VariableMenu({ spec, currentStepId, onInsert }: Props) {
  const [open, setOpen] = useState(false)
  const items = useMemo(() => buildItems(spec, currentStepId), [spec, currentStepId])

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 gap-1 px-1.5 text-label-xs text-muted-foreground"
          title="Insert a workflow variable"
        >
          <Icon icon={Variable} size="xs" />
          Insert
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-0 overflow-hidden">
        <div className="border-b border-border px-2 py-1.5 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Insert variable
        </div>
        <ul className="max-h-64 overflow-y-auto">
          {items.length === 0 ? (
            <li className="px-3 py-2 text-xs text-muted-foreground">
              No earlier steps yet. Add a step before this one to reference its output.
            </li>
          ) : items.map((item, idx) => (
            <li key={`${item.group}-${item.token}-${idx}`}>
              {idx === 0 || items[idx - 1].group !== item.group ? (
                <div className="border-b border-border bg-card px-3 py-1 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {item.group}
                </div>
              ) : null}
              <button
                type="button"
                className="flex w-full items-start gap-2 px-3 py-1.5 text-left text-xs hover:bg-accent"
                onClick={() => {
                  onInsert(item.token)
                  setOpen(false)
                }}
              >
                <Icon icon={Plus} size="xs" className="mt-0.5 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 flex-col">
                  <code className="font-mono text-code-xs text-foreground truncate">{item.token}</code>
                  <span className="text-label-xs text-muted-foreground">{item.label}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

function buildItems(spec: WorkflowSpec, currentStepId: string | null): Insertable[] {
  const items: Insertable[] = []

  // 1. Workflow inputs (always available).
  for (const inputKey of Object.keys(spec.inputs ?? {})) {
    items.push({
      group: 'Inputs',
      token: `\${inputs.${inputKey}}`,
      label: `Workflow input "${inputKey}"`,
    })
  }

  // 2. Outputs of every step earlier than the current one. The runner
  //    treats step order in the array as topological — only earlier ids
  //    can be referenced.
  const stepIdx = currentStepId ? spec.steps.findIndex((s) => s.id === currentStepId) : spec.steps.length
  const earlier = stepIdx < 0 ? spec.steps : spec.steps.slice(0, stepIdx)
  for (const step of earlier) {
    items.push(...stepVariables(step))
  }

  return items
}

function stepVariables(step: StepBase): Insertable[] {
  const out: Insertable[] = []
  // Every kind exposes .output (the StepResult.output the runner sets).
  out.push({
    group: `Step "${step.id}"`,
    token: `\${steps.${step.id}.output}`,
    label: `${step.kind} output`,
  })
  // Kind-specific suggestions for the most common cases.
  switch (step.kind) {
    case 'wait':
      out.push({
        group: `Step "${step.id}"`,
        token: `\${steps.${step.id}.outcome}`,
        label: 'wait outcome (elapsed | matched | timed_out)',
      })
      out.push({
        group: `Step "${step.id}"`,
        token: `\${steps.${step.id}.payload}`,
        label: 'wait payload (event body when kind=event)',
      })
      break
    case 'approval':
      out.push({
        group: `Step "${step.id}"`,
        token: `\${steps.${step.id}.decision}`,
        label: 'approval decision (approved | denied | timed_out)',
      })
      break
  }
  return out
}
