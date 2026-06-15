import { Wifi, WifiOff } from 'lucide-react'
import { Card, LoadingState, Icon } from '@nomik/ui'
import { useWorkflowRunSteps } from '../hooks/useWorkflowRun'
import { useWorkflowRunEvents } from '../hooks/useWorkflowRunEvents'
import { StepRunCard } from './StepRunCard'

interface Props {
  workspaceId: string
  runId: string
  /** False once the run is terminal — stops the step poll + live WS stream and
   *  hides the live/reconnecting indicator (a finished run isn't "live"). */
  live?: boolean
}

// Tail of step_run rows for the run, with a live-connection indicator. The
// hooks pull two sources in parallel — server-truth (polled REST) + live
// (NATS WS) — and TanStack Query invalidations from the WS hook glue them
// together so the timeline never goes stale.
export function RunDetailTimeline({ workspaceId, runId, live = true }: Props) {
  const { data: steps, isLoading } = useWorkflowRunSteps(workspaceId, runId, live)
  const liveRun = useWorkflowRunEvents(workspaceId, runId, live)

  if (isLoading) {
    return <LoadingState label="Loading timeline…" />
  }

  const rows = steps ?? []
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>{rows.length} step{rows.length === 1 ? '' : 's'}</span>
        {/* The live indicator only makes sense while the run can still emit
            events. For a terminal run there's no stream, so showing
            "Reconnecting…" forever would be a lie — render nothing. */}
        {live ? (
          <span className="inline-flex items-center gap-1.5">
            {liveRun.connected ? (
              <>
                <Icon icon={Wifi} size="sm" className="text-positive" />
                Live
              </>
            ) : (
              <>
                <Icon icon={WifiOff} size="sm" className="text-muted-foreground" />
                Reconnecting…
              </>
            )}
          </span>
        ) : null}
      </div>
      {rows.length === 0 ? (
        <Card className="border-dashed px-6 py-12 text-center text-sm text-muted-foreground">
          No steps yet. The first transition will appear here within a second.
        </Card>
      ) : (
        <ol className="space-y-2">
          {rows.map((step) => (
            <li key={step.id}>
              <StepRunCard step={step} workspaceId={workspaceId} />
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
