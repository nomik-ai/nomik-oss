// next-UX P3 — the board's TABLE layout (board↔records parity): the same tasks as the kanban, rendered
// through the shared @nomik/ui DataGrid (the grid primitive the records table uses), ordered by recency.
// Read-only — a row opens the task detail drawer; state still changes on the kanban or via an agent.
import { GitBranch, Hash, LayoutDashboard, PanelRight } from 'lucide-react'
import { Badge, Card, CardContent, DataGrid, EmptyState, Icon, TooltipHint, type DataGridColumn } from '@nomik/ui'
import { relativeTime } from '@/shared/lib/relativeTime'
import { CrewStack } from '@/shared/components/CrewStack'
import { LANE_BADGE, priorityMeta, stateLabel, stateTone } from '../lib/boardLanes'
import type { Directory } from '@/shared/hooks/useDirectory'
import type { BoardTask } from '../api/types'

export function TaskTable({ tasks, dir, showChannel, onOpen }: {
  tasks: BoardTask[]; dir: Directory; showChannel: boolean; onOpen: (id: string) => void
}) {
  const now = Date.now()
  const columns: DataGridColumn<BoardTask>[] = [
    { id: 'title', header: 'Task', cell: (t) => <span className="font-medium">{t.title}</span> },
    { id: 'state', header: 'State', width: 130, cell: (t) => <Badge variant={LANE_BADGE[stateTone(t.state)]}>{stateLabel(t.state)}</Badge> },
    {
      id: 'priority', header: 'Priority', width: 96,
      cell: (t) => { const p = priorityMeta(t.priority); return p ? <Badge variant={p.tone === 'high' ? 'warning' : p.tone === 'low' ? 'outline' : 'secondary'}>{p.label}</Badge> : <span className="text-muted-foreground/40">—</span> },
    },
    {
      id: 'crew', header: 'Crew', width: 120,
      cell: (t) => t.owners.length === 0 ? <span className="text-code-xs text-muted-foreground/70">Unclaimed</span> : <CrewStack crew={t.crew.map((a) => ({ id: a.principalId ?? a.label, label: a.label, kind: a.kind }))} />,
    },
    ...(showChannel ? [{
      id: 'channel', header: 'Channel', width: 150,
      cell: (t: BoardTask) => <span className="inline-flex items-center gap-1 text-code-xs text-muted-foreground"><Icon icon={Hash} size="xs" /> {dir.channelName(t.channelId)}</span>,
    } as DataGridColumn<BoardTask>] : []),
    {
      id: 'updated', header: 'Updated', width: 110,
      cell: (t) => (
        <span className="inline-flex items-center gap-1 text-code-xs text-muted-foreground">
          {t.workflowRunId && <Icon icon={GitBranch} size="xs" aria-label="Part of a workflow run" />}
          {t.updatedAt ? relativeTime(t.updatedAt, now) : '—'}
        </span>
      ),
    },
    {
      id: '__open', header: '', width: 44,
      cell: (t) => (
        <TooltipHint label="Open task">
          <button type="button" aria-label="Open task" onClick={() => onOpen(t.taskId)}
            className="-mx-1 inline-flex rounded p-1 text-muted-foreground hover:bg-muted/60 hover:text-foreground">
            <PanelRight className="size-4" />
          </button>
        </TooltipHint>
      ),
    },
  ]
  return (
    <Card className="mt-4">
      <CardContent className="p-0">
        <DataGrid
          ariaLabel="Tasks"
          columns={columns}
          rows={tasks}
          getRowId={(t) => t.taskId}
          sort={null}
          onSortChange={() => {}}
          onCellActivate={(id) => onOpen(id)}
          height={560}
          emptyState={<EmptyState variant="bare" icon={LayoutDashboard} title="No tasks" description="Nothing matches this filter." />}
        />
      </CardContent>
    </Card>
  )
}
