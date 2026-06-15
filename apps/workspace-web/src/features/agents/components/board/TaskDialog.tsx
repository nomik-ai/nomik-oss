import { useState } from 'react'
import {
  Button,
  Card,
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  Input,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  Textarea,
} from '@nomik/ui'
import { ChatMarkdown } from '../ChatMarkdown'
import { openWorkspaceFile } from '@/features/workspace/stores/workspacePanelStore'
import { resolveContainerPath } from '@/shared/lib/workspacePath'
import { getOperatorId, getOperatorLabel } from '@/features/auth/operator'
import { useFormatters } from '@/shared/intl'
import type { Task, TaskState } from '../../types'
import { MultiAgentPicker } from './MultiAgentPicker'
import { BOARD_COLUMNS } from './boardColumns'

// Operator-editable subset of a task (drag-to-move sets `state`; the modal
// edits the rest). owners/reviewers are arrays (0/1/many) — soft, never
// enforced by the tool layer.
export type TaskPatch = {
  state?: TaskState
  title?: string
  details?: string
  priority?: Task['priority']
  owners?: string[]
  reviewers?: string[]
}

interface TaskDialogProps {
  task: Task
  agentOptions: { id: string; label: string }[]
  labelOf: (id: string) => string
  onClose: () => void
  onUpdateTask: (id: string, patch: TaskPatch) => void
  onOpenChannel?: (channelId: string) => void
}

// Open/edit a single task: full detail (acceptance, artifacts, history) + an
// inline edit form. `key={task.id}` on the caller resets the form when
// switching tasks. Save sends only the patch.
export function TaskDialog({ task, agentOptions, labelOf, onClose, onUpdateTask, onOpenChannel }: TaskDialogProps) {
  const fmt = useFormatters()
  const [title, setTitle] = useState(task.title)
  const [details, setDetails] = useState(task.details)
  const [state, setState] = useState<TaskState>(task.state)
  const [priority, setPriority] = useState<Task['priority']>(task.priority)
  const [owners, setOwners] = useState<string[]>(task.owners ?? [])
  const [reviewers, setReviewers] = useState<string[]>(task.reviewers ?? [])

  // Include any current owner/reviewer not in the live roster (e.g. an offline
  // agent) so the picker can still display + keep it.
  const people = [...agentOptions]
  for (const id of [...(task.owners ?? []), ...(task.reviewers ?? [])]) {
    if (id && !people.some((p) => p.id === id)) people.push({ id, label: labelOf(id) })
  }
  const toggle = (list: string[], set: (v: string[]) => void) => (id: string) =>
    set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  const save = () => {
    onUpdateTask(task.id, { title: title.trim() || task.title, details, state, priority, owners, reviewers })
    onClose()
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="break-words pr-6">{task.title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <div className="font-mono text-code-xs text-muted-foreground">{task.id}</div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">State</span>
              <Select value={state} onValueChange={(v) => setState(v as TaskState)}>
                <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {BOARD_COLUMNS.map((c) => <SelectItem key={c.state} value={c.state}>{c.label}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">Priority</span>
              <Select value={priority} onValueChange={(v) => setPriority(v as Task['priority'])}>
                <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="low">low</SelectItem>
                  <SelectItem value="medium">medium</SelectItem>
                  <SelectItem value="high">high</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Title</span>
            <Input size="sm" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Details (markdown)</span>
            <Textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={4} className="text-sm font-mono" />
          </label>
          {details.trim() && (
            <Card className="px-2 py-1.5">
              <div className="text-label-xs text-muted-foreground mb-0.5">Preview</div>
              <ChatMarkdown fromAgentId={task.owners?.[0]} onFileOpen={openWorkspaceFile}>{details}</ChatMarkdown>
            </Card>
          )}
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">
              Owners {owners.length > 1 && <span className="text-label-xs">· co-owned ({owners.length})</span>}
            </span>
            <MultiAgentPicker people={people} selected={owners} onToggle={toggle(owners, setOwners)} emptyLabel="No agents available" />
          </div>
          <div className="space-y-1">
            <span className="text-xs text-muted-foreground">Reviewers</span>
            <MultiAgentPicker people={people} selected={reviewers} onToggle={toggle(reviewers, setReviewers)} emptyLabel="No agents available" />
          </div>
          <div className="text-code-xs text-muted-foreground">
            channel:{' '}
            {onOpenChannel
              ? <button className="text-link hover:underline" onClick={() => onOpenChannel(task.channelId)}>#{task.channelId}</button>
              : `#${task.channelId}`}
            {' · created '}{fmt.instant(task.createdAt)}
          </div>
          {task.acceptanceCriteria.length > 0 && (
            <div>
              <div className="text-xs font-semibold mb-1">Acceptance criteria</div>
              <ul className="list-disc pl-5 space-y-0.5 text-sm">{task.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
            </div>
          )}
          {task.artifacts.length > 0 && (
            <div>
              <div className="text-xs font-semibold mb-1">Artifacts</div>
              <ul className="space-y-0.5 text-sm font-mono text-positive">
                {task.artifacts.map((a, i) => {
                  const target = resolveContainerPath(a, task.owners?.[0])
                  return (
                    <li key={i} className="break-all">
                      {target
                        ? <button type="button" className="text-left hover:underline" onClick={() => openWorkspaceFile(target)} title="Open in workspace">{a}</button>
                        : a}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {task.log.length > 0 && (
            <div>
              <div className="text-xs font-semibold mb-1">History</div>
              <ul className="space-y-1 text-code-xs text-muted-foreground max-h-32 overflow-y-auto">
                {task.log.slice().reverse().map((l, i) => (
                  <li key={i}>
                    <span className="font-mono">{fmt.instant(l.ts, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> · @{l.by === getOperatorId() ? getOperatorLabel() : labelOf(l.by)} · {l.event}{l.note ? ` — ${l.note}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="default" onClick={save}>Save changes</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
