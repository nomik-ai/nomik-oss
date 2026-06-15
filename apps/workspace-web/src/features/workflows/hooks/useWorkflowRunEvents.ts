import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useRunEventSocket } from '../api/workflowEventsApi'
import type { RunEventFrame, RunStatus } from '../api/types'

export interface StepTimelineEntry {
  stepId: string
  phase: 'started' | 'completed' | 'failed' | 'gated'
  ts: string
  kind?: string
  attempt?: number
  durationMs?: number
  costUsdCents?: number
  output?: unknown
  error?: string
  approvalId?: string
}

export interface RunLiveState {
  events: StepTimelineEntry[]
  completed: boolean
  finalStatus: RunStatus | null
  totalCostUsdCents: number | null
  connected: boolean
}

// Subscribes to the workflow-run stream and accumulates events into a
// step-keyed timeline. Each step.* subject path looks like
// `t.<ws>.workflows.<runId>.step.<stepId>.<phase>` — we pull stepId out of
// the subject (the runner doesn't repeat it in the payload).
//
// On run.completed we invalidate the cached run + step-runs so polled
// hooks (useWorkflowRun, useWorkflowRunSteps) pick up the terminal status
// immediately even if the user never opens the timeline.
export function useWorkflowRunEvents(workspaceId: string | null, runId: string | null, live = true): RunLiveState {
  const qc = useQueryClient()
  const [state, setState] = useState<Omit<RunLiveState, 'connected'>>({
    events: [],
    completed: false,
    finalStatus: null,
    totalCostUsdCents: null,
  })
  const stateRef = useRef(state)
  stateRef.current = state

  const handleFrame = (frame: RunEventFrame) => {
    if (frame.type === 'connected') return
    if (frame.type === 'step') {
      const segments = frame.subject.split('.')
      // ['t', '<ws>', 'workflows', '<runId>', 'step', '<stepId>', '<phase>']
      const stepId = segments[5] ?? 'unknown'
      const entry: StepTimelineEntry = {
        stepId,
        phase: frame.phase,
        ts: frame.payload.ts,
        kind: frame.payload.kind,
        attempt: frame.payload.attempt,
        durationMs: frame.payload.durationMs,
        costUsdCents: frame.payload.costUsdCents,
        output: frame.payload.output,
        error: frame.payload.error,
        approvalId: frame.payload.approvalId,
      }
      setState((prev) => ({ ...prev, events: [...prev.events, entry] }))
      // The runner persists step_run rows on every transition; refresh
      // the step list so the polled table reflects this without waiting
      // for the 3s poll tick.
      void qc.invalidateQueries({ queryKey: ['workflowRunSteps', workspaceId, runId] })
      return
    }
    if (frame.type === 'run.completed') {
      setState((prev) => ({
        ...prev,
        completed: true,
        finalStatus: frame.payload.status,
        totalCostUsdCents: frame.payload.totalCostUsdCents,
      }))
      void qc.invalidateQueries({ queryKey: ['workflowRun', workspaceId, runId] })
      void qc.invalidateQueries({ queryKey: ['workflowRunSteps', workspaceId, runId] })
      void qc.invalidateQueries({ queryKey: ['workflowRuns', workspaceId] })
    }
  }

  // Don't open (or keep) the stream for a terminal run — there will never be
  // another frame, so a connection would only churn reconnect attempts.
  const { connected } = useRunEventSocket(workspaceId, runId, handleFrame, live)

  // Reset accumulated events when the runId changes — otherwise navigating
  // between runs leaks the previous run's timeline into the next render.
  useEffect(() => {
    setState({ events: [], completed: false, finalStatus: null, totalCostUsdCents: null })
  }, [workspaceId, runId])

  return { ...state, connected }
}
