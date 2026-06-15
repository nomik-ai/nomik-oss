import { Link } from 'react-router'
import { AlertTriangle, ArrowRight, Bot, Calendar, CheckCircle2, Clock, History, MessageSquare, Pin, Play, Sparkles, User, Webhook, XCircle } from 'lucide-react'
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Icon } from '@nomik/ui'
import { useAgentLabel } from '@/features/knowledge/hooks/useAgentLabel'
import type { RunStatus, TriggerKind, WorkflowRow } from '../api/types'
import { absoluteNextRun, cronToText, relativeTime, timeAgo } from '../lib/scheduleSummary'

// Past-run status → label + tone for the "Last run" line.
const RUN_STATUS_LABEL: Partial<Record<RunStatus, string>> = {
  success: 'succeeded', failed: 'failed', timed_out: 'timed out',
  budget_exceeded: 'over budget', cancelled: 'cancelled',
  running: 'running', pending: 'queued', gated: 'awaiting approval', waiting: 'waiting',
}
const isFailStatus = (s: RunStatus | null | undefined) =>
  s === 'failed' || s === 'timed_out' || s === 'budget_exceeded' || s === 'cancelled'

const TRIGGER_ICON: Record<TriggerKind, typeof Bot> = {
  manual: Pin,
  webhook: Webhook,
  schedule: Calendar,
  internal: Sparkles,
  agent_invoked: MessageSquare,
}

const TRIGGER_LABEL: Record<TriggerKind, string> = {
  manual: 'Manual',
  webhook: 'Webhook',
  schedule: 'Schedule',
  internal: 'Internal',
  agent_invoked: 'Agent',
}

interface Props {
  workspaceId: string
  workflow: WorkflowRow
  onRun?: (workflowId: string) => void
  runDisabled?: boolean
}

export function WorkflowCard({ workspaceId, workflow, onRun, runDisabled }: Props) {
  const Trigger = TRIGGER_ICON[workflow.triggerKind]
  const editPath = `/workspaces/${workspaceId}/workflows/${workflow.id}/edit`
  const runsPath = `/workspaces/${workspaceId}/workflows/${workflow.id}/runs`
  const resolveAgentLabel = useAgentLabel()
  const authorDisplay = workflow.authorKind === 'agent'
    ? (resolveAgentLabel(workflow.authorId) ?? workflow.authorId.slice(0, 8))
    : workflow.authorId.slice(0, 8)
  const authorIcon = workflow.authorKind === 'agent' ? <Icon icon={Bot} size="xs" /> : <Icon icon={User} size="xs" />

  // A scheduled workflow is INERT until a human approves a version (migration
  // 194). Surface that + the actual cadence + next fire, so "Schedule" stops
  // being an opaque badge with no "when" and no "will it even run".
  const isSchedule = workflow.triggerKind === 'schedule'
  const unapproved = workflow.approvedVersion == null
  const cadence = isSchedule ? cronToText(workflow.triggerConfig?.cron, workflow.triggerConfig?.timezone) : null
  const nextAbs = isSchedule && !unapproved ? absoluteNextRun(workflow.nextRunAt) : null
  const nextRel = isSchedule && !unapproved ? relativeTime(workflow.nextRunAt) : null

  // Run history — counts + last run (any trigger kind, not just schedule).
  const stats = workflow.runStats
  const lastAgo = timeAgo(stats?.lastRunAt)
  const lastLabel = stats?.lastStatus ? (RUN_STATUS_LABEL[stats.lastStatus] ?? stats.lastStatus) : null
  const lastFailed = isFailStatus(stats?.lastStatus)

  return (
    <Card className="flex flex-col h-full">
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <CardTitle className="text-base truncate">{workflow.name}</CardTitle>
            <CardDescription className="mt-1 line-clamp-2">
              {workflow.description || 'No description.'}
            </CardDescription>
          </div>
          <Badge variant="secondary" className="shrink-0 gap-1">
            <Trigger className="h-3 w-3" />
            {TRIGGER_LABEL[workflow.triggerKind]}
          </Badge>
        </div>
        {isSchedule ? (
          <div className="mt-2 space-y-1">
            {cadence ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon icon={Calendar} size="xs" className="shrink-0" />
                <span className="truncate">{cadence}</span>
              </p>
            ) : null}
            {unapproved ? (
              <p className="flex items-center gap-1.5 text-xs font-medium text-warning-ink">
                <Icon icon={AlertTriangle} size="xs" className="shrink-0" />
                Not approved yet — won’t run until a human approves it
              </p>
            ) : nextAbs ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon icon={Clock} size="xs" className="shrink-0" />
                <span className="truncate">Next run: {nextAbs}{nextRel ? ` (${nextRel})` : ''}</span>
              </p>
            ) : (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon icon={Clock} size="xs" className="shrink-0" />
                Approved — arming on the next scheduler tick
              </p>
            )}
          </div>
        ) : null}
        {/* Run history — every trigger kind. "Last run" + the success/fail tally
            so the operator sees whether it actually works, not just when. */}
        {stats ? (
          <div className="mt-2 space-y-1">
            {stats.total === 0 ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Icon icon={History} size="xs" className="shrink-0" />
                Never run yet
              </p>
            ) : (
              <>
                <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  {lastFailed ? <Icon icon={XCircle} size="xs" className="shrink-0 text-destructive" /> : <Icon icon={CheckCircle2} aria-hidden size="xs" className="shrink-0 text-positive" />}
                  <span className="truncate">
                    Last run: {lastAgo}{lastLabel ? ` · ${lastLabel}` : ''}
                  </span>
                </p>
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Icon icon={Play} size="xs" className="shrink-0" />
                  <span>{stats.total} run{stats.total === 1 ? '' : 's'}</span>
                  <span className="inline-flex items-center gap-1 text-positive">{stats.success} ✓</span>
                  {stats.failed > 0 ? <span className="inline-flex items-center gap-1 text-destructive">{stats.failed} ✗</span> : null}
                </p>
              </>
            )}
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="flex-1 flex flex-col justify-end gap-3 pt-0">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            {authorIcon}
            <span className="truncate max-w-[10rem]">{authorDisplay}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            {workflow.approvedVersion != null && (
              <Badge variant="secondary" size="xs">approved v{workflow.approvedVersion}</Badge>
            )}
            v{workflow.currentVersion}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to={editPath}>Edit</Link>
          </Button>
          <Button asChild size="sm" variant="ghost">
            <Link to={runsPath}>Runs</Link>
          </Button>
          {/* Manual "Run now" only fires for trigger kinds the backend accepts on
              a manual run (manual / agent_invoked); webhook / schedule / internal
              fire via their own ingress and would 409 here. */}
          {onRun && (workflow.triggerKind === 'manual' || workflow.triggerKind === 'agent_invoked') ? (
            <Button
              size="sm"
              className="ml-auto gap-1.5"
              onClick={() => onRun(workflow.id)}
              disabled={runDisabled}
            >
              Run
              <Icon icon={ArrowRight} size="sm" />
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
