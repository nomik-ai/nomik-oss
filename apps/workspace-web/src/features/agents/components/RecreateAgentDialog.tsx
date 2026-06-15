import { useState } from 'react'
import { RotateCcw, Loader2, AlertTriangle } from 'lucide-react'
import { Button, Checkbox, cn, Icon } from '@nomik/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@nomik/ui'

interface RecreateAgentDialogProps {
  agentLabel: string
  recreating?: boolean
  onClose: () => void
  onConfirm: (opts: { freshConversation: boolean; wipeMemory: boolean }) => void
}

// Rebuilds the agent in a fresh container from the latest image. Default keeps the
// agent's memory, persona and chat history (just restarts); two opt-in escalations.
// Wrapped in Radix Dialog — gets focus trap, ESC-to-close, focus restoration, and
// outside-click-to-close for free (the prior hand-rolled overlay had none of these).
export function RecreateAgentDialog({ agentLabel, recreating, onClose, onConfirm }: RecreateAgentDialogProps) {
  const [freshConversation, setFreshConversation] = useState(false)
  const [wipe, setWipe] = useState(false)

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !recreating) onClose() }}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon icon={RotateCcw} className="text-primary" /> Recreate {agentLabel}?
          </DialogTitle>
          <DialogDescription>
            Rebuilds the agent in a <span className="text-foreground font-medium">fresh container from the latest image</span>.
            By default it keeps the agent's memory, persona and chat history — it just comes back new.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <label className="flex items-start gap-2 cursor-pointer">
            <Checkbox checked={freshConversation} disabled={wipe} onCheckedChange={(v) => setFreshConversation(!!v)} className="mt-0.5" />
            <span>
              <span className="font-medium">Fresh conversation</span>
              <span className="block text-xs text-muted-foreground">Forget the current conversation. Keeps persona + memory.</span>
            </span>
          </label>

          <label className="flex items-start gap-2 cursor-pointer">
            <Checkbox checked={wipe} onCheckedChange={(v) => setWipe(!!v)} className="mt-0.5" />
            <span>
              <span className="font-medium text-destructive flex items-center gap-1"><Icon icon={AlertTriangle} size="sm" /> Wipe everything</span>
              <span className="block text-xs text-muted-foreground">Delete the agent's memory volume <em>and</em> chat history — a true blank slate.</span>
            </span>
          </label>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={recreating}>Cancel</Button>
          <Button
            variant={wipe ? 'destructive' : 'default'}
            disabled={recreating}
            onClick={() => onConfirm({ freshConversation, wipeMemory: wipe })}
          >
            {recreating ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <RotateCcw className={cn('h-4 w-4 mr-1')} />}
            {wipe ? 'Wipe & recreate' : 'Recreate'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
