import { useMemo, useState } from 'react'
import { X, Hand, FileText, GitBranch, Plus, Link2 } from 'lucide-react'
import { Button, cn, Dot, Input, Icon, StatusChip, Tag, TooltipHint } from '@nomik/ui'
import type { FloorToken, Task, TaskState, Workflow } from '../types'
import { runStatusKind } from '@/shared/lib/status'
import { BOARD_COLUMNS, PRIORITY_COLOR, STAGE_DOT } from './board/boardColumns'
import { TaskDialog, type TaskPatch } from './board/TaskDialog'
import { NewTaskDialog } from './board/NewTaskDialog'

// Body the operator submits to create a task/epic from the board (POST /api/sandbox/tasks).
export interface NewTaskInput {
  title: string
  details: string
  channelId: string
  priority: Task['priority']
  parentTaskId?: string
  dependsOn: string[]
  acceptanceCriteria: string[]
}

interface BoardViewProps {
  tasks: Task[]
  workflows: Workflow[]
  floors: Record<string, FloorToken>
  connected: boolean
  labelOf: (id: string) => string
  onStartWorkflow: (title: string, details: string) => void
  startingWorkflow?: boolean
  onOpenChannel?: (channelId: string) => void
  onUpdateTask?: (id: string, patch: TaskPatch) => void
  // Create a task/epic from the board (operator HITL). Enables the "+ New task" header button.
  onCreateTask?: (input: NewTaskInput) => void
  // Channel id to pre-fill the new-task form (the scoped board's channel, else 'global').
  defaultTaskChannelId?: string
  // The FULL (unfiltered) board task list — `tasks` may be channel-scoped, but dependency ids
  // ("blocked by") often point at tasks on OTHER boards, so depends-on lookup uses this. Defaults
  // to `tasks` when the parent doesn't pass it.
  allTasks?: Task[]
  agentOptions?: { id: string; label: string }[]
  className?: string
  // When set, this board is scoped to a single channel (board.<channelId>) — the title reflects it
  // and the tasks/approvals/workflows arrays are already filtered by the parent.
  scopeLabel?: string
  // Exit the board (the header X) — returns to the chat. Same affordance as the workspace panel's close.
  onClose?: () => void
}

// The task board surface (live tasks + workflows). Approvals are NOT shown here
// — every approval (connector-gate, hire, workflow) lives on the Approvals
// surface so the operator has a single attention home.
// Extracted in Phase 9: TaskDialog (open-task modal) + MultiAgentPicker
// (chip picker) + BOARD_COLUMNS metadata live under ./board/. This file is
// the board JSX + drag-drop state.
export function BoardView({
  tasks, workflows, floors, connected, labelOf,
  onStartWorkflow, startingWorkflow,
  onOpenChannel, onUpdateTask, onCreateTask, defaultTaskChannelId, allTasks, agentOptions = [], className, scopeLabel, onClose,
}: BoardViewProps) {
  const [showStart, setShowStart] = useState(false)
  const [wfTitle, setWfTitle] = useState('')
  const [wfDetails, setWfDetails] = useState('')
  const [dragId, setDragId] = useState<string | null>(null)
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [showNewTask, setShowNewTask] = useState(false)
  const openTask = openTaskId ? tasks.find((t) => t.id === openTaskId) ?? null : null
  const canEdit = !!onUpdateTask

  // Dependency lookup uses the full board (deps can span channels); fall back to the visible set.
  const taskById = useMemo(() => {
    const m = new Map<string, Task>()
    for (const t of (allTasks ?? tasks)) m.set(t.id, t)
    return m
  }, [allTasks, tasks])

  const submitWorkflow = () => {
    if (!wfTitle.trim()) return
    onStartWorkflow(wfTitle.trim(), wfDetails.trim())
    setWfTitle(''); setWfDetails(''); setShowStart(false)
  }

  const byState = useMemo(() => {
    const m: Record<TaskState, Task[]> = { open: [], claimed: [], in_progress: [], in_review: [], done: [], blocked: [] }
    for (const t of tasks) (m[t.state] ?? m.open).push(t)
    return m
  }, [tasks])
  const heldFloors = useMemo(
    () => Object.values(floors).filter((f) => Date.parse(f.expiresAt) > Date.now()),
    [floors],
  )

  // One task card — reused for top-level tasks and (indented) sub-tasks.
  const renderCard = (t: Task) => (
    <div
      draggable={canEdit}
      onDragStart={canEdit ? () => setDragId(t.id) : undefined}
      onDragEnd={canEdit ? () => setDragId(null) : undefined}
      onClick={() => setOpenTaskId(t.id)}
      title="Open task"
      className={cn(
        'rounded-md border bg-card p-2 space-y-1',
        canEdit && 'cursor-grab active:cursor-grabbing hover:border-primary/50',
        dragId === t.id && 'opacity-50',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm font-medium leading-tight break-words">{t.title}</span>
        <span className={cn('text-label-xs uppercase shrink-0', PRIORITY_COLOR[t.priority])}>{t.priority}</span>
      </div>
      <div className="text-code-xs text-muted-foreground font-mono">{t.id}</div>
      <div className="flex items-center justify-between gap-2 text-code-xs">
        <span className="text-muted-foreground">
          {t.owners?.length ? t.owners.map((o) => `@${labelOf(o)}`).join(', ') : 'unclaimed'}
          {t.reviewers?.length ? ` · rev ${t.reviewers.map((r) => `@${labelOf(r)}`).join(', ')}` : ''}
        </span>
        {onOpenChannel && (
          <button
            className="text-link hover:underline"
            onClick={(e) => { e.stopPropagation(); onOpenChannel(t.channelId) }}
            title="Open source channel"
          >#{t.channelId}</button>
        )}
      </div>
      {t.acceptanceCriteria.length > 0 && (
        <div className="text-code-xs text-muted-foreground">{t.acceptanceCriteria.length} acceptance criteria</div>
      )}
      {t.artifacts.length > 0 && (
        <div className="flex items-center gap-1 text-code-xs text-positive" title={t.artifacts.join('\n')}>
          <Icon icon={FileText} size="xs" /> {t.artifacts.length} artifact{t.artifacts.length === 1 ? '' : 's'}
        </div>
      )}
      {renderDeps(t)}
    </div>
  )

  // Depends-on / blocked badge. A dep counts as a blocker only if the referenced task is known AND
  // not yet 'done'. Unknown ids (other board not loaded) don't block. All-done → a subtle chip.
  const renderDeps = (t: Task) => {
    if (!t.dependsOn?.length) return null
    const blockers = t.dependsOn
      .map((id) => taskById.get(id))
      .filter((dep): dep is Task => !!dep && dep.state !== 'done')
    if (blockers.length > 0) {
      return (
        <Tag tone="danger" title={blockers.map((b) => `${b.id} — ${b.title} (${b.state})`).join('\n')}>
          ⛓ blocked by {blockers.length}
        </Tag>
      )
    }
    return (
      <Tag tone="neutral" title={t.dependsOn.join('\n')}>
        <Icon icon={Link2} size="xs" /> depends on {t.dependsOn.length}
      </Tag>
    )
  }

  return (
    <div className={cn('flex flex-col min-h-0 min-w-0 bg-background', className)}>
      <div className="shrink-0 border-b border-border-highlight-soft px-4 py-2 flex items-center gap-2">
        <Dot size="md" className={connected ? 'bg-success' : 'bg-offline'} title={connected ? 'live' : 'reconnecting'} />
        <span className="sr-only">{connected ? 'Connection live' : 'Reconnecting'}</span>
        <span className="text-sm font-semibold">Work board</span>
        {scopeLabel && (
          <Tag tone="neutral" title="This board is filtered to one channel">#{scopeLabel}</Tag>
        )}
        <span className="text-xs text-muted-foreground">{tasks.length} task{tasks.length === 1 ? '' : 's'}</span>
        {heldFloors.length > 0 && (
          <div className="ml-2 flex items-center gap-1.5">
            {heldFloors.map((f) => (
              <Tag key={f.channelId} tone="warning" title={f.intent}>
                <Icon icon={Hand} size="xs" /> @{labelOf(f.holder)} · #{f.channelId}
              </Tag>
            ))}
          </div>
        )}
        <div className="flex-1" />
        {onCreateTask && (
          <Button variant="outline" size="sm" onClick={() => setShowNewTask(true)}>
            <Plus className="h-3.5 w-3.5 mr-1" /> New task
          </Button>
        )}
        {onClose && (
          <Button variant="ghost" size="icon-sm" aria-label="Close board" onClick={onClose}>
            <Icon icon={X} />
          </Button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto">
        {/* Feature pipelines (P4): deterministic spec → build → review → done */}
        <div className="border-b p-3 space-y-2">
          <div className="flex items-center gap-2">
            <Icon icon={GitBranch} size="sm" className="text-signature" />
            <span className="text-xs font-semibold">Feature pipelines</span>
            <span className="text-code-xs text-muted-foreground">{workflows.filter((w) => w.state === 'running').length} running</span>
            <div className="flex-1" />
            <Button size="sm" variant="outline" onClick={() => setShowStart((s) => !s)}>
              <Plus className="h-3.5 w-3.5 mr-1" /> New pipeline
            </Button>
          </div>

          {showStart && (
            <div className="rounded-md border bg-background p-2 space-y-2">
              <Input size="sm" value={wfTitle} onChange={(e) => setWfTitle(e.target.value)} placeholder="Feature title (e.g. CSV→JSON converter)" />
              <Input size="sm" value={wfDetails} onChange={(e) => setWfDetails(e.target.value)} placeholder="Details / context (optional)" />
              <div className="flex justify-end gap-1">
                <Button size="sm" variant="ghost" onClick={() => setShowStart(false)}>Cancel</Button>
                <Button size="sm" variant="default" disabled={!wfTitle.trim() || startingWorkflow} onClick={submitWorkflow}>
                  Start (spec→build→review)
                </Button>
              </div>
            </div>
          )}

          {workflows.length === 0 ? (
            <div className="text-code-xs text-muted-foreground">No pipelines yet. Start one to drive a feature deterministically through spec → build → review.</div>
          ) : (
            workflows.map((wf) => (
              <div key={wf.id} className="rounded-md border bg-card p-2">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium break-words flex-1">{wf.title}</span>
                  <StatusChip status={runStatusKind(wf.state)} label={wf.state} className="shrink-0" />
                </div>
                <div className="mt-1.5 flex items-center gap-1">
                  {wf.stages.map((s, i) => (
                    <div key={s.name} className="flex items-center gap-1">
                      <Dot size="md" className={STAGE_DOT[s.state]} title={s.state} />
                      <span className={cn('text-code-xs', s.state === 'active' ? 'font-semibold' : 'text-muted-foreground')}>{s.name}<span className="sr-only"> — {s.state}</span></span>
                      {i < wf.stages.length - 1 && <span className="text-muted-foreground/40 text-code-xs px-0.5">→</span>}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>

        {tasks.length === 0 ? (
          <div className="text-muted-foreground text-center py-12 text-sm">The board is empty. Tasks appear here as agents create and claim work.</div>
        ) : (
          <div className="overflow-x-auto p-3">
            <div className="flex gap-3 min-w-max">
              {BOARD_COLUMNS.map((col) => (
                <div
                  key={col.state}
                  className={cn('w-64 shrink-0 rounded-md', canEdit && dragId && 'outline-dashed outline-1 outline-border/60')}
                  onDragOver={canEdit ? (e) => e.preventDefault() : undefined}
                  onDrop={canEdit ? () => { if (dragId) onUpdateTask!(dragId, { state: col.state }); setDragId(null) } : undefined}
                >
                  <div className="flex items-center gap-1.5 mb-2 px-1">
                    <Dot size="md" className={col.dot} />
                    <span className="text-xs font-semibold">{col.label}</span>
                    <span className="text-code-xs text-muted-foreground">{byState[col.state].length}</span>
                  </div>
                  <div className="space-y-2 min-h-[40px]">
                    {(() => {
                      const inCol = byState[col.state]
                      // Roots in this column: no parent, or a parent that isn't in THIS column (cross-column
                      // children still show as roots so nothing disappears). Same-column children nest below.
                      const roots = inCol.filter((t) => !t.parentTaskId || !inCol.some((p) => p.id === t.parentTaskId))
                      return roots.map((t) => {
                        const kids = inCol.filter((c) => c.parentTaskId === t.id)
                        return (
                          <div key={t.id} className="space-y-2">
                            {renderCard(t)}
                            {kids.map((c) => (
                              <TooltipHint key={c.id} label="sub-task">
                                <div className="ml-3 border-l border-border/50 pl-2">
                                  {renderCard(c)}
                                </div>
                              </TooltipHint>
                            ))}
                          </div>
                        )
                      })
                    })()}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {openTask && onUpdateTask && (
        <TaskDialog
          key={openTask.id}
          task={openTask}
          agentOptions={agentOptions}
          labelOf={labelOf}
          onClose={() => setOpenTaskId(null)}
          onUpdateTask={onUpdateTask}
          onOpenChannel={onOpenChannel}
        />
      )}

      {showNewTask && onCreateTask && (
        <NewTaskDialog
          defaultChannelId={defaultTaskChannelId ?? 'global'}
          onClose={() => setShowNewTask(false)}
          onCreate={onCreateTask}
        />
      )}
    </div>
  )
}
