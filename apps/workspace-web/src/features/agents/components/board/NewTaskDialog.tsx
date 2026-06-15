import { useState } from 'react'
import {
  Button,
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
  Input,
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  Textarea,
} from '@nomik/ui'
import type { Task } from '../../types'
import type { NewTaskInput } from '../BoardView'

interface NewTaskDialogProps {
  // Default board scope for the new task: 'global' (workspace-wide) or a channel id when the
  // board is filtered to one channel.
  defaultChannelId: string
  onClose: () => void
  onCreate: (input: NewTaskInput) => void
}

// Split a comma/newline list into trimmed, non-empty tokens (dependsOn ids).
const splitCsv = (s: string): string[] =>
  s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
// Acceptance criteria: one per line.
const splitLines = (s: string): string[] =>
  s.split('\n').map((x) => x.trim()).filter(Boolean)

// Operator-driven "create task/epic from the board" form. Mirrors TaskDialog's styling. On submit
// it POSTs to /api/sandbox/tasks via the parent's onCreate; the new task arrives over the board WS
// (no manual refetch). Human-only is enforced server-side.
export function NewTaskDialog({ defaultChannelId, onClose, onCreate }: NewTaskDialogProps) {
  const [title, setTitle] = useState('')
  const [details, setDetails] = useState('')
  const [channelId, setChannelId] = useState(defaultChannelId || 'global')
  const [priority, setPriority] = useState<Task['priority']>('medium')
  const [parentTaskId, setParentTaskId] = useState('')
  const [dependsOn, setDependsOn] = useState('')
  const [acceptanceCriteria, setAcceptanceCriteria] = useState('')

  const submit = () => {
    const t = title.trim()
    if (!t) return
    onCreate({
      title: t,
      details: details.trim(),
      channelId: channelId.trim() || 'global',
      priority,
      parentTaskId: parentTaskId.trim() || undefined,
      dependsOn: splitCsv(dependsOn),
      acceptanceCriteria: splitLines(acceptanceCriteria),
    })
    onClose()
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New task / epic</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Title <span className="text-destructive">*</span></span>
            <Input size="sm" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="What needs doing?" autoFocus />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Details (markdown)</span>
            <Textarea value={details} onChange={(e) => setDetails(e.target.value)} rows={3} className="text-sm font-mono" placeholder="Context / scope (optional)" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-xs text-muted-foreground">Board: Global / a channel id</span>
              <Input size="sm" value={channelId} onChange={(e) => setChannelId(e.target.value)} placeholder="global" className="font-mono" />
            </label>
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
            <span className="text-xs text-muted-foreground">Parent task id (optional — makes this a sub-task)</span>
            <Input size="sm" value={parentTaskId} onChange={(e) => setParentTaskId(e.target.value)} placeholder="t-…" className="font-mono" />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Depends on (optional — comma-separated task ids; "blocked by")</span>
            <Input size="sm" value={dependsOn} onChange={(e) => setDependsOn(e.target.value)} placeholder="t-…, t-…" className="font-mono" />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">Acceptance criteria (optional — one per line)</span>
            <Textarea value={acceptanceCriteria} onChange={(e) => setAcceptanceCriteria(e.target.value)} rows={3} className="text-sm" placeholder={'e.g.\nUnit tests pass\nReviewed by a peer'} />
          </label>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="default" disabled={!title.trim()} onClick={submit}>Create task</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
