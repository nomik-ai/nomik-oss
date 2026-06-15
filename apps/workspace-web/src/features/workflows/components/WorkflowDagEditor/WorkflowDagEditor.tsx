import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import type { StepBase, StepKind, WorkflowSpec } from '../../api/types'
import { useCreateRun } from '../../hooks/useWorkflowRuns'
import { lintWorkflowSpec } from '../../lib/workflowSpecLint'
import { DagCanvas } from './DagCanvas'
import { DagToolbar } from './DagToolbar'
import { TriggerConfigPanel } from './TriggerConfigPanel'
import { StepConfigPanel } from './StepConfigPanel'
import { StepPalette } from './StepPalette'
import { defaultStepFor } from './stepDefaults'
import { useHistoryState } from './useHistoryState'
import { useEditorKeyboard } from './useEditorKeyboard'

interface Props {
  workspaceId: string
  workflowId: string | null  // null when isNew
  isNew: boolean
  initialSpec: WorkflowSpec
  onSave: (spec: WorkflowSpec) => Promise<void>
  saving: boolean
}

// Editor state goes through useHistoryState so every mutation is undoable.
// Selection is OUTSIDE history — selecting a different step doesn't add
// noise to the undo stack (same call shape as Figma / Linear).
interface EditorState {
  spec: WorkflowSpec
  positions: Record<string, { x: number; y: number }>
}

export function WorkflowDagEditor({ workspaceId, workflowId, isNew, initialSpec, onSave, saving }: Props) {
  const navigate = useNavigate()
  const history = useHistoryState<EditorState>({ spec: initialSpec, positions: {} })
  const { state: { spec, positions: nodePositions }, reset: resetHistory } = history

  // Selection is multi by design — Set<string> instead of string|null. The
  // config panel hides itself when count !== 1 (the kind-specific form
  // makes no sense across heterogeneous steps); delete acts on the whole set.
  const [selection, setSelection] = useState<Set<string>>(() => {
    const first = initialSpec.steps[0]?.id
    return first ? new Set([first]) : new Set()
  })
  const createRun = useCreateRun(workspaceId)

  const lintErrors = useMemo(() => lintWorkflowSpec(spec), [spec])
  const canSave = lintErrors.length === 0

  // Reset history + selection only when the underlying workflow IDENTITY
  // changes (route id swap) — guarded by the last-seen id so this is a no-op
  // on every other render. Without the guard this effect is an infinite loop:
  // its body calls reset() + setSelection() (each forces a re-render), and the
  // naive deps churn every render —
  //   • `initialSpec` is a fresh object on many parent renders (query data),
  //   • `useHistoryState` returns a NEW api object every render —
  // so the effect would re-fire → reset → re-render → re-fire …
  // ("Maximum update depth exceeded"). Depending on the stable `reset`
  // callback + an id-guard keeps it honest for exhaustive-deps AND correct.
  const lastWorkflowId = useRef<string | null>(null)
  useEffect(() => {
    if (lastWorkflowId.current === initialSpec.id) return
    lastWorkflowId.current = initialSpec.id
    resetHistory({ spec: initialSpec, positions: {} })
    const first = initialSpec.steps[0]?.id
    setSelection(first ? new Set([first]) : new Set())
  }, [initialSpec, resetHistory])

  // Convenience setters that wrap the editor state into a single history step.
  const setSpec = useCallback((updater: (prev: WorkflowSpec) => WorkflowSpec) => {
    history.set((prev) => ({ ...prev, spec: updater(prev.spec) }))
  }, [history])

  const setPositions = useCallback((updater: (prev: Record<string, { x: number; y: number }>) => Record<string, { x: number; y: number }>) => {
    history.set((prev) => ({ ...prev, positions: updater(prev.positions) }))
  }, [history])

  const singleSelectedId = selection.size === 1 ? [...selection][0]! : null
  const selectedStep = useMemo(
    () => (singleSelectedId ? spec.steps.find((s) => s.id === singleSelectedId) ?? null : null),
    [spec.steps, singleSelectedId],
  )

  const handleAddStep = useCallback((kind: StepKind) => {
    const step = defaultStepFor(kind)
    history.set((prev) => ({ ...prev, spec: { ...prev.spec, steps: [...prev.spec.steps, step] } }))
    setSelection(new Set([step.id]))
  }, [history])

  const handleDropStep = useCallback((kind: StepKind, position: { x: number; y: number }) => {
    const step = defaultStepFor(kind)
    history.set((prev) => ({
      spec: { ...prev.spec, steps: [...prev.spec.steps, step] },
      positions: { ...prev.positions, [step.id]: position },
    }))
    setSelection(new Set([step.id]))
  }, [history])

  const handleNodeMove = useCallback((stepId: string, position: { x: number; y: number }) => {
    setPositions((prev) => ({ ...prev, [stepId]: position }))
  }, [setPositions])

  const handleUpdateStep = useCallback((next: StepBase) => {
    if (!singleSelectedId) return
    const prevId = singleSelectedId
    history.set((prev) => {
      const nextSpec = {
        ...prev.spec,
        steps: prev.spec.steps.map((s) => (s.id === prevId ? next : s)),
      }
      // Migrate any position override when the id changes.
      let nextPositions = prev.positions
      if (next.id !== prevId && prevId in prev.positions) {
        const { [prevId]: pos, ...rest } = prev.positions
        nextPositions = { ...rest, [next.id]: pos }
      }
      return { spec: nextSpec, positions: nextPositions }
    })
    if (next.id !== prevId) {
      setSelection(new Set([next.id]))
    }
  }, [history, singleSelectedId])

  const handleDeleteSelected = useCallback(() => {
    if (selection.size === 0) return
    const toDelete = selection
    history.set((prev) => {
      const nextSpec = { ...prev.spec, steps: prev.spec.steps.filter((s) => !toDelete.has(s.id)) }
      const nextPositions = { ...prev.positions }
      for (const id of toDelete) delete nextPositions[id]
      return { spec: nextSpec, positions: nextPositions }
    })
    setSelection(new Set())
    toast.success(`Removed ${toDelete.size} step${toDelete.size === 1 ? '' : 's'}`)
  }, [history, selection])

  const handleSelectAll = useCallback(() => {
    setSelection(new Set(spec.steps.map((s) => s.id)))
  }, [spec.steps])

  const handleEscape = useCallback(() => {
    setSelection(new Set())
  }, [])

  const handleSelectAdjacent = useCallback((direction: 'prev' | 'next') => {
    if (spec.steps.length === 0) return
    if (selection.size === 0) {
      // No selection — start at the first or last step depending on direction.
      const start = direction === 'next' ? spec.steps[0] : spec.steps[spec.steps.length - 1]
      setSelection(new Set([start.id]))
      return
    }
    const currentId = [...selection][selection.size - 1]
    const idx = spec.steps.findIndex((s) => s.id === currentId)
    if (idx < 0) return
    const nextIdx = direction === 'next'
      ? Math.min(idx + 1, spec.steps.length - 1)
      : Math.max(idx - 1, 0)
    setSelection(new Set([spec.steps[nextIdx].id]))
  }, [selection, spec.steps])

  const handleSave = useCallback(async () => {
    if (!canSave) {
      toast.error(lintErrors[0])
      return
    }
    try {
      await onSave(spec)
    } catch (err) {
      toast.error(extractApiErrorMessage(err))
    }
  }, [canSave, lintErrors, onSave, spec])

  const handleRun = useCallback(() => {
    if (!workflowId) return
    createRun.mutate(
      { workflowId },
      {
        onSuccess: ({ runId }) => {
          toast.success(`Run started: ${runId.slice(0, 8)}…`)
          navigate(`/workspaces/${workspaceId}/workflow-runs/${runId}`)
        },
      },
    )
  }, [createRun, navigate, workflowId, workspaceId])

  // Cmd+S / Cmd+Z / Cmd+Shift+Z / Delete / Esc / Arrow up-down / Cmd+A
  useEditorKeyboard({
    onSave: handleSave,
    onUndo: history.undo,
    onRedo: history.redo,
    onDelete: handleDeleteSelected,
    onEscape: handleEscape,
    onSelectAll: handleSelectAll,
    onSelectPrev: () => handleSelectAdjacent('prev'),
    onSelectNext: () => handleSelectAdjacent('next'),
  })

  // Canvas → editor selection bridge. Single-id args from the canvas are
  // converted to a one-element Set; null clears selection. Multi-select via
  // Cmd/Shift+click on the canvas is supported via the additive prop.
  const handleCanvasSelect = useCallback((stepId: string | null, additive?: boolean) => {
    setSelection((prev) => {
      if (stepId == null) return new Set()
      if (additive) {
        const next = new Set(prev)
        if (next.has(stepId)) next.delete(stepId)
        else next.add(stepId)
        return next
      }
      return new Set([stepId])
    })
  }, [])

  return (
    <div className="flex h-[calc(100vh-4rem)] flex-col">
      <DagToolbar
        workspaceId={workspaceId}
        workflowId={workflowId}
        spec={spec}
        onSpecChange={(next) => setSpec(() => next)}
        onSave={handleSave}
        saving={saving}
        canSave={canSave}
        onRun={handleRun}
        runDisabled={createRun.isPending}
        isNew={isNew}
        onUndo={history.undo}
        onRedo={history.redo}
        canUndo={history.canUndo}
        canRedo={history.canRedo}
      />
      <TriggerConfigPanel
        workspaceId={workspaceId}
        workflowId={workflowId}
        spec={spec}
        onSpecChange={(next) => setSpec(() => next)}
      />
      {lintErrors.length > 0 ? (
        <StateBanner
          tone="error"
          title={lintErrors[0]}
          meta={lintErrors.length > 1 ? `+${lintErrors.length - 1} more` : undefined}
        />
      ) : null}
      <div className="flex min-h-0 flex-1">
        <StepPalette onAdd={handleAddStep} />
        <div className="min-w-0 flex-1 bg-background">
          <DagCanvas
            steps={spec.steps}
            selection={selection}
            onSelect={handleCanvasSelect}
            onDropStepKind={handleDropStep}
            nodePositions={nodePositions}
            onNodeMove={handleNodeMove}
          />
        </div>
        <StepConfigPanel
          step={selectedStep}
          multiCount={selection.size > 1 ? selection.size : undefined}
          workspaceId={workspaceId}
          spec={spec}
          onChange={handleUpdateStep}
          onDelete={handleDeleteSelected}
        />
      </div>
    </div>
  )
}
