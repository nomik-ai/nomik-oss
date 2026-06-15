// next-UX P3 — record-grade task detail for the board (board↔records parity). A read-only SIDE PEEK over a
// board_task projection: state · priority · provenance (creator + created/updated, T5 cyan agent treatment
// matching the records ProvenanceBadge) · crew · channel · goal · workflow · parent. The board's KV store
// is the system-of-record, so there's no edit here — state changes happen by dragging a card or when an
// agent moves the task. Built on the shared @nomik/ui Sheet (the same drawer the resource-view kit docks),
// so the board stays live behind the peek. See docs/specs/RECORDS-BOARD-PARITY-SPEC.md.
import { type ReactNode } from 'react'
import { Link } from 'react-router'
import { Bot, GitBranch, Hash, ListTree, Target } from 'lucide-react'
import { Badge, Icon, Sheet, SheetBody, SheetHeader } from '@nomik/ui'
import { relativeTime } from '@/shared/lib/relativeTime'
import { CrewStack } from '@/shared/components/CrewStack'
import { LANE_BADGE, priorityMeta, stateLabel, stateTone } from '../lib/boardLanes'
import type { Directory } from '@/shared/hooks/useDirectory'
import type { BoardTask } from '../api/types'

export function TaskDetailDrawer({ task, wsId, dir, onClose }: { task: BoardTask; wsId: string; dir: Directory; onClose: () => void }) {
  const prio = priorityMeta(task.priority)
  const now = Date.now()
  const crew = task.crew.map((a) => ({ id: a.principalId ?? a.label, label: a.label, kind: a.kind }))
  return (
    <Sheet label={task.title} mode="peek" resizable resizeStorageKey="board-task" onClose={onClose}>
      <SheetHeader title={task.title} onClose={onClose} />
      <SheetBody>
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={LANE_BADGE[stateTone(task.state)]}>{stateLabel(task.state)}</Badge>
            {prio && <Badge variant={prio.tone === 'high' ? 'warning' : prio.tone === 'low' ? 'outline' : 'secondary'}>{prio.label} priority</Badge>}
          </div>

          {/* Provenance — same cyan agent treatment as the records ProvenanceBadge (T5: agent identity = cyan). */}
          {(task.creator || task.createdAt || task.updatedAt) && (
            <div className="space-y-0.5 text-sm">
              {task.creator && (
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <span>Created by</span>
                  {task.creator.kind === 'agent'
                    ? <span className="inline-flex items-center gap-1 text-signature"><Bot className="size-3.5" aria-hidden /> {task.creator.label}</span>
                    : <span className="font-medium text-foreground">{task.creator.label}</span>}
                </div>
              )}
              <p className="text-code-xs text-muted-foreground">
                {task.createdAt && <>Created {relativeTime(task.createdAt, now)}</>}
                {task.createdAt && task.updatedAt && ' · '}
                {task.updatedAt && <>updated {relativeTime(task.updatedAt, now)}</>}
              </p>
            </div>
          )}

          <dl className="space-y-2 text-sm">
            <Field label="Crew">{task.owners.length === 0 ? <span className="text-muted-foreground">Unclaimed</span> : <CrewStack crew={crew} />}</Field>
            <Field label="Channel"><span className="inline-flex items-center gap-1"><Icon icon={Hash} size="xs" /> {dir.channelName(task.channelId)}</span></Field>
            {task.goalId && (
              <Field label="Goal">
                <Link to={`/workspaces/${wsId}/goals/${task.goalId}`} className="inline-flex items-center gap-1 text-primary hover:underline">
                  <Icon icon={Target} size="xs" /> <span className="truncate">{dir.goalTitle(task.goalId)}</span>
                </Link>
              </Field>
            )}
            {task.workflowRunId && (
              <Field label="Workflow"><span className="inline-flex items-center gap-1 text-muted-foreground"><Icon icon={GitBranch} size="xs" /> Part of a workflow run</span></Field>
            )}
            {task.parentTaskId && (
              <Field label="Parent"><span className="inline-flex items-center gap-1 text-muted-foreground"><Icon icon={ListTree} size="xs" /> A subtask</span></Field>
            )}
          </dl>

          <p className="rounded-md bg-muted/40 px-2.5 py-1.5 text-code-xs leading-relaxed text-muted-foreground">
            The board mirrors the crew’s live task store. State changes when an agent moves the task, or when you drag its card.
          </p>
        </div>
      </SheetBody>
    </Sheet>
  )
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-3">
      <dt className="w-20 shrink-0 text-code-xs uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  )
}
