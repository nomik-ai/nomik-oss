import { useMemo } from 'react'

import { Card, LoadingState } from '@nomik/ui'
import { useWorkflow } from '../hooks/useWorkflow'
import { useWorkflowRunSteps } from '../hooks/useWorkflowRun'
import { useWorkflowRunEvents } from '../hooks/useWorkflowRunEvents'
import { DagCanvas } from './WorkflowDagEditor/DagCanvas'
import type { StepNodeData } from './WorkflowDagEditor/StepNode'
import type { StepRunStatus } from '../api/types'

interface Props {
  workspaceId: string
  runId: string
  workflowId: string
  /** False once the run is terminal — stops the step poll + live WS stream
   *  (a finished run emits no more events). Defaults to live. */
  live?: boolean
}

// Read-only DAG renderer for the run-detail page. Reuses the editor's
// DagCanvas + Dagre layout so the graph shape is identical to the authoring
// view — operators get visual continuity between "I edited this" and
// "here's what's running". Status pills come from a merged source:
//   - workflow_step_run rows (server-truth, the safety net)
//   - live WS events (latency-free updates)
// Whichever has the latest transition wins.
export function RunDagView({ workspaceId, runId, workflowId, live = true }: Props) {
  const { data: detail, isLoading: loadingSpec } = useWorkflow(workspaceId, workflowId)
  const { data: stepRuns } = useWorkflowRunSteps(workspaceId, runId, live)
  const liveRun = useWorkflowRunEvents(workspaceId, runId, live)

  const liveStatus = useMemo<Record<string, StepNodeData['status']>>(() => {
    const out: Record<string, StepNodeData['status']> = {}
    // Pass 1 — server-truth: last-write-wins per stepId
    for (const sr of stepRuns ?? []) {
      out[sr.stepId] = mapStepRunStatus(sr.status)
    }
    // Pass 2 — live overlay: WS events override the polled state because
    // they carry the latest transition (server hasn't necessarily round-tripped
    // back into stepRuns yet).
    for (const ev of liveRun.events) {
      if (ev.phase === 'gated') out[ev.stepId] = 'gated'
      else if (ev.phase === 'completed') out[ev.stepId] = 'success'
      else if (ev.phase === 'failed') out[ev.stepId] = 'failed'
      else if (ev.phase === 'started') out[ev.stepId] = 'running'
    }
    return out
  }, [stepRuns, liveRun.events])

  if (loadingSpec) {
    return <LoadingState label="Loading run graph…" />
  }

  const spec = detail?.spec
  if (!spec) {
    return (
      <Card className="border-dashed px-6 py-8 text-center text-sm text-muted-foreground">
        Workflow spec unavailable — graph view hidden. Step list below still works.
      </Card>
    )
  }

  return (
    <Card className="h-[24rem] overflow-hidden">
      <DagCanvas
        steps={spec.steps}
        selection={EMPTY_SELECTION}
        onSelect={NO_OP_SELECT}
        liveStatus={liveStatus}
      />
    </Card>
  )
}

const EMPTY_SELECTION = new Set<string>()
const NO_OP_SELECT = () => { /* read-only — selection isn't actionable on run detail */ }

function mapStepRunStatus(s: StepRunStatus): StepNodeData['status'] {
  switch (s) {
    case 'running': return 'running'
    case 'success': return 'success'
    case 'failed':  return 'failed'
    case 'skipped': return 'skipped'
    case 'gated':   return 'gated'
  }
}
