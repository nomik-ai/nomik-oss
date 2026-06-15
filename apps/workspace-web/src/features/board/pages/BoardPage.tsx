import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { Columns3, Target, GitBranch, Hash, LayoutDashboard, PanelRight, Table2 } from 'lucide-react'
import { Badge, Card, CardContent, cn, EmptyState, Icon, LoadingState, PageHeader, SimpleSelect, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useDirectory, type Directory } from '@/shared/hooks/useDirectory'
import { CrewStack } from '@/shared/components/CrewStack'
import { useBoardTasks } from '../hooks/useBoardTasks'
import { useUpdateBoardTask, type TaskState } from '../hooks/useUpdateBoardTask'
import { boardLaneBuckets, isDroppableLane, distinctChannels, distinctGoals, priorityMeta, LANE_BADGE } from '../lib/boardLanes'
import { TaskDetailDrawer } from '../components/TaskDetailDrawer'
import { TaskTable } from '../components/TaskTable'
import type { BoardTask } from '../api/types'

// next-UX P3 (M3), frame f11 — the crew's shared Kanban. Reads the board_task projection via
// /v1/workspaces/:wsId/board/tasks and polls (15s). KV stays the system-of-record (agents move work);
// a human can also DRAG a card to a new lane — that PATCHes the task via runtime-api, which publishes
// board.task.updated → the projector → this read-model. Lanes ride the shared records view-model
// (boardLaneBuckets → groupByField); the by-channel + by-goal filters are derived from the tasks
// (AND-combined) so a goal's whole board, or one channel's, is one click away.
// The by-goal filter's special selections (distinct from a real goal id): all goals, or only
// tasks with no goal attributed yet.
const GOAL_ALL = '__all__'
const GOAL_NONE = '__none__'

export function BoardPage() {
  const { wsId = '' } = useParams()
  const { data: tasks, isLoading, isError, error, refetch, isPlaceholderData } = useBoardTasks(wsId)
  const dir = useDirectory()
  const update = useUpdateBoardTask(wsId)

  // Deep-linked from a Goal HUB ("see this goal's tasks") → preset the goal filter from ?goal=. The
  // ScopeBar can still change it afterwards; distinctGoals only lists goals that have tasks, so a preset
  // goal with none shows an empty board (faithful — "no tasks for this goal yet").
  const [searchParams] = useSearchParams()
  const [channel, setChannel] = useState<string | null>(null) // null = all channels
  const [goalFilter, setGoalFilter] = useState<string>(() => searchParams.get('goal') ?? GOAL_ALL)
  const [dragId, setDragId] = useState<string | null>(null)
  const [overKey, setOverKey] = useState<string | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [layout, setLayout] = useState<'kanban' | 'table'>('kanban')
  const [openId, setOpenId] = useState<string | null>(null)

  const channels = useMemo(() => distinctChannels(tasks ?? []), [tasks])
  // Only goals that actually have tasks on the board, labelled; an "Unlinked" chip appears when
  // some task carries no goal. The filter row hides entirely when nothing is goal-linked.
  const goalChips = useMemo(() => distinctGoals(tasks ?? []), [tasks])
  const hasUnlinked = useMemo(() => (tasks ?? []).some((t) => !t.goalId), [tasks])
  const filtered = useMemo(() => {
    let out = tasks ?? []
    if (channel) out = out.filter((t) => t.channelId === channel)
    if (goalFilter === GOAL_NONE) out = out.filter((t) => !t.goalId)
    else if (goalFilter !== GOAL_ALL) out = out.filter((t) => t.goalId === goalFilter)
    return out
  }, [tasks, channel, goalFilter])
  const lanes = useMemo(() => boardLaneBuckets(filtered), [filtered])
  const stateById = useMemo(() => new Map(filtered.map((t) => [t.taskId, t.state])), [filtered])
  const openTask = useMemo(() => (openId ? (tasks ?? []).find((t) => t.taskId === openId) ?? null : null), [openId, tasks])

  // Move a task to a new lane. Guarded to a real, droppable state and a genuine change, so dropping a
  // card on its own lane (or the "Other" lane) is a no-op and never fires a pointless PATCH.
  const moveTo = useCallback((taskId: string, laneKey: string) => {
    if (!isDroppableLane(laneKey) || stateById.get(taskId) === laneKey) return
    // reason: isDroppableLane(laneKey) ⟺ laneKey ∈ the canonical LANES keys ⟺ a valid TaskState.
    update.mutate({ taskId, state: laneKey as TaskState })
  }, [stateById, update])

  // Keyboard move: shift the focused card to the adjacent lane (skipping the non-droppable "Other"),
  // following it across the remount so moves chain (matches the Records kanban a11y).
  const nudge = useCallback((taskId: string, fromLaneIdx: number, dir: -1 | 1) => {
    const target = lanes[fromLaneIdx + dir]
    if (!target || !isDroppableLane(target.key)) return
    setFocusId(taskId)
    moveTo(taskId, target.key)
  }, [lanes, moveTo])

  useEffect(() => {
    if (!focusId) return
    document.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(focusId)}"]`)?.focus()
    setFocusId(null)
  }, [focusId, lanes])

  return (
    <WorkspaceShell subpath="board">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader
            icon={Columns3}
            title="Board"
            description="The crew's shared Kanban — every task, by state. Drag a card (or use ← / →) to move it; your agents move work too."
          />

          {/* Compact scope bar — one row, two inline selectors (channel + goal). Surfaces only the
              selectors that are meaningful: channel selector when >1 channel exists; goal selector
              when any task is goal-linked. AND-combined so "this goal in this channel" is one pick.
              Uses SimpleSelect (Radix, T5-styled) instead of two stacked chip rows so the Kanban
              columns are never pushed down by the filter UI (frame f11 — "scope: Fix checkout ▾"). */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
            {(channels.length > 1 || goalChips.length > 0) ? (
              <ScopeBar
                channels={channels}
                channel={channel}
                onChannelChange={setChannel}
                goalChips={goalChips}
                hasUnlinked={hasUnlinked}
                goalFilter={goalFilter}
                onGoalChange={setGoalFilter}
                dir={dir}
              />
            ) : <span aria-hidden />}
            <LayoutToggle value={layout} onChange={setLayout} />
          </div>

          {isLoading ? (
            <LoadingState block label="Loading board…" className="py-16" />
          ) : isError ? (
            <StateBanner tone="error" title="Couldn’t load the board" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: refetch }} className="mt-6" />
          ) : (tasks?.length ?? 0) === 0 ? (
            <EmptyState icon={LayoutDashboard} title="No tasks yet" description="Your crew’s work will show up here as agents pick up tasks." className="mt-6" />
          ) : filtered.length === 0 ? (
            <EmptyState icon={LayoutDashboard} title="No tasks match this filter" description="Clear the filter to see the full board." variant="bare" className="mt-6" />
          ) : layout === 'table' ? (
            <TaskTable tasks={filtered} dir={dir} showChannel={channel === null} onOpen={setOpenId} />
          ) : (
            <div className={cn('mt-4 flex gap-3 overflow-x-auto pb-4', scopePendingClass(isPlaceholderData))} aria-busy={isPlaceholderData}>
              {lanes.map((lane, laneIdx) => {
                const droppable = isDroppableLane(lane.key)
                return (
                  <section
                    key={lane.key}
                    aria-label={lane.label}
                    className="flex w-72 shrink-0 flex-col"
                    onDragOver={droppable ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOverKey(lane.key) } : undefined}
                    onDragLeave={droppable ? () => setOverKey((k) => (k === lane.key ? null : k)) : undefined}
                    onDrop={droppable ? (e) => {
                      e.preventDefault()
                      const id = e.dataTransfer.getData('text/plain')
                      if (id) moveTo(id, lane.key)
                      setDragId(null); setOverKey(null)
                    } : undefined}
                  >
                    <header className="mb-2 flex items-center gap-2 px-0.5">
                      <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{lane.label}</h2>
                      <Badge variant={LANE_BADGE[lane.tone]} className="shrink-0">{lane.tasks.length}</Badge>
                    </header>
                    <ul className={cn('flex min-h-16 flex-col gap-2 rounded-lg', overKey === lane.key && droppable && 'ring-2 ring-ring')}>
                      {lane.tasks.map((t) => (
                        <BoardCard
                          key={t.taskId}
                          task={t}
                          wsId={wsId}
                          dir={dir}
                          showChannel={channel === null}
                          laneLabel={lane.label}
                          isDragging={dragId === t.taskId}
                          onDragStart={() => setDragId(t.taskId)}
                          onDragEnd={() => { setDragId(null); setOverKey(null) }}
                          onNudge={(d) => nudge(t.taskId, laneIdx, d)}
                          onOpen={() => setOpenId(t.taskId)}
                        />
                      ))}
                      {lane.tasks.length === 0 && (
                        <li className="rounded-lg border border-dashed border-border/60 py-6 text-center text-xs text-muted-foreground/50">—</li>
                      )}
                    </ul>
                  </section>
                )
              })}
            </div>
          )}

          {openTask && <TaskDetailDrawer task={openTask} wsId={wsId} dir={dir} onClose={() => setOpenId(null)} />}
        </div>
      </div>
    </WorkspaceShell>
  )
}

// Kanban ⇆ Table layout toggle (board↔records parity — the records surface has a LayoutSwitcher; the
// board's two meaningful layouts are the state kanban + a flat table).
function LayoutToggle({ value, onChange }: { value: 'kanban' | 'table'; onChange: (v: 'kanban' | 'table') => void }) {
  const btn = (v: 'kanban' | 'table', label: string, icon: typeof Columns3) => (
    <button
      type="button" onClick={() => onChange(v)} aria-pressed={value === v}
      className={cn('inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-sm transition-colors',
        value === v ? 'bg-secondary text-secondary-foreground' : 'text-muted-foreground hover:text-foreground')}
    >
      <Icon icon={icon} size="xs" /> {label}
    </button>
  )
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-border p-0.5" role="group" aria-label="Board layout">
      {btn('kanban', 'Board', Columns3)}
      {btn('table', 'Table', Table2)}
    </div>
  )
}

// ─── ScopeBar ────────────────────────────────────────────────────────────────
// One compact row of inline scope selectors that sits between the PageHeader and
// the Kanban lanes. Two SimpleSelect dropdowns appear only when meaningful (>1
// channel, or at least one goal-linked task). Together they AND-combine exactly
// as the old two-row chip sets did, but without stacking the filter UI.

interface ScopeBarProps {
  channels: string[]
  channel: string | null
  onChannelChange: (c: string | null) => void
  goalChips: string[]
  hasUnlinked: boolean
  goalFilter: string
  onGoalChange: (g: string) => void
  dir: Directory
}

const CHANNEL_ALL = '__ch_all__'

function ScopeBar({
  channels, channel, onChannelChange,
  goalChips, hasUnlinked, goalFilter, onGoalChange,
  dir,
}: ScopeBarProps) {
  // Channel options: "All channels" sentinel first, then one entry per channel.
  const channelOptions = useMemo(() => [
    { value: CHANNEL_ALL, label: 'All channels' },
    ...channels.map((c) => ({ value: c, label: dir.channelName(c) })),
  ], [channels, dir])

  // Goal options: "All goals" sentinel + real goals + optional "No goal".
  const goalOptions = useMemo(() => [
    { value: GOAL_ALL, label: 'All goals' },
    ...goalChips.map((g) => ({ value: g, label: dir.goalTitle(g) })),
    ...(hasUnlinked ? [{ value: GOAL_NONE, label: 'No goal' }] : []),
  ], [goalChips, hasUnlinked, dir])

  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* Label pill matching wireframe "scope:" prefix */}
      <span className="text-xs font-medium text-muted-foreground select-none">scope</span>

      {channels.length > 1 && (
        <span className="inline-flex items-center gap-1.5">
          <Icon icon={Hash} size="xs" className="text-muted-foreground/60" aria-hidden />
          <SimpleSelect
            value={channel ?? CHANNEL_ALL}
            onValueChange={(v) => onChannelChange(v === CHANNEL_ALL ? null : v)}
            options={channelOptions}
            aria-label="Filter by channel"
            className="h-7 rounded-full border-border px-3 text-xs font-medium"
          />
        </span>
      )}

      {goalChips.length > 0 && (
        <span className="inline-flex items-center gap-1.5">
          <Icon icon={Target} size="xs" className="text-muted-foreground/60" aria-hidden />
          <SimpleSelect
            value={goalFilter}
            onValueChange={onGoalChange}
            options={goalOptions}
            aria-label="Filter by goal"
            className="h-7 rounded-full border-border px-3 text-xs font-medium"
          />
        </span>
      )}
    </div>
  )
}

function BoardCard({
  task, wsId, dir, showChannel, laneLabel, isDragging, onDragStart, onDragEnd, onNudge, onOpen,
}: {
  task: BoardTask
  wsId: string
  dir: Directory
  showChannel: boolean
  laneLabel: string
  isDragging: boolean
  onDragStart: () => void
  onDragEnd: () => void
  onNudge: (dir: -1 | 1) => void
  onOpen: () => void
}) {
  const prio = priorityMeta(task.priority)
  const goalName = task.goalId ? dir.goalTitle(task.goalId) : null
  // Crew is resolved server-side (identity.principals) — kind/label are authoritative, never via the
  // directory (which mislabels an owner absent from the loaded roster). dir stays for channel/goal names.
  const crew = task.crew.map((a) => ({ id: a.principalId ?? a.label, label: a.label, kind: a.kind }))
  return (
    <li
      data-card-id={task.taskId}
      draggable
      tabIndex={0}
      aria-label={`${task.title}, in ${laneLabel}. Use the left and right arrow keys to move it between lanes.`}
      className={cn('cursor-grab rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing', isDragging && 'opacity-50')}
      onDragStart={(e) => { e.dataTransfer.setData('text/plain', task.taskId); e.dataTransfer.effectAllowed = 'move'; onDragStart() }}
      onDragEnd={onDragEnd}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') { e.preventDefault(); onNudge(1) }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); onNudge(-1) }
      }}
    >
      <Card className="group relative">
        <button
          type="button" aria-label="Open task" title="Open task" draggable={false}
          onClick={(e) => { e.stopPropagation(); onOpen() }}
          onKeyDown={(e) => e.stopPropagation()}
          className="absolute right-1.5 top-1.5 z-sticky rounded p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
        >
          <PanelRight className="size-4" />
        </button>
        <CardContent className="p-3">
          <p className="pr-6 text-sm font-medium leading-snug">{task.title}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-code-xs text-muted-foreground">
            {prio && (
              <Badge variant={prio.tone === 'high' ? 'warning' : prio.tone === 'low' ? 'outline' : 'secondary'} className="shrink-0">
                {prio.label}
              </Badge>
            )}
            {task.owners.length === 0
              ? <span className="text-muted-foreground/70">Unclaimed</span>
              : <CrewStack crew={crew} />}
            {showChannel && (
              <span className="inline-flex items-center gap-1">
                <Icon icon={Hash} size="xs" /> {dir.channelName(task.channelId)}
              </span>
            )}
            {task.workflowRunId && (
              <span className="inline-flex items-center gap-1"><Icon icon={GitBranch} size="xs" /> run</span>
            )}
          </div>
          {goalName && (
            <Link
              to={`/workspaces/${wsId}/goals/${task.goalId}`}
              draggable={false}
              className="mt-2 inline-flex max-w-full items-center gap-1 text-code-xs text-primary hover:underline"
            >
              <Icon icon={Target} size="xs" /> <span className="truncate">{goalName}</span>
            </Link>
          )}
        </CardContent>
      </Card>
    </li>
  )
}
