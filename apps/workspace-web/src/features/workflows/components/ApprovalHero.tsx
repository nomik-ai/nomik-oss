import { ShieldCheck } from 'lucide-react'
import { Button, Callout, Icon } from '@nomik/ui'
import type { RunRow } from '../api/types'

interface Props {
  run: RunRow
  onResume: () => void
  resuming?: boolean
}

// Render only when run.status === 'gated'. Hero-level — eats the top of
// the run-detail page so the operator can't miss it. The Resume button hits
// POST /workflow-runs/:runId/resume, which is the server-side equivalent of
// approving the gate. (The actual approval UI for human-targeted approvals
// lives in the chat card.workflow_diff widget; this is the "I'm here on the
// run detail page and want to unblock it" path.)
export function ApprovalHero({ run, onResume, resuming }: Props) {
  const stepLabel = run.currentStepId ? (
    <code className="font-mono text-sm">{run.currentStepId}</code>
  ) : <span className="text-sm">an approval step</span>

  return (
    <Callout variant="info" size="lg" className="flex items-start gap-4 overflow-hidden p-4 shadow-sm">
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-info-tint text-info">
        <Icon icon={ShieldCheck} size="md" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-code-xs font-semibold uppercase tracking-wider">
          Awaiting approval
        </div>
        <p className="mt-1 text-sm text-foreground">
          This run is paused at {stepLabel}. It will resume the moment the gate is approved.
        </p>
        {run.error?.message ? (
          <p className="mt-2 text-xs text-muted-foreground">{run.error.message}</p>
        ) : null}
        <div className="mt-3 flex items-center gap-2">
          <Button size="sm" onClick={onResume} disabled={resuming}>
            {resuming ? 'Resuming…' : 'Resume'}
          </Button>
          <span className="text-code-xs text-muted-foreground">
            Resume marks the gate as approved and continues the run.
          </span>
        </div>
      </div>
    </Callout>
  )
}
