import { useState } from 'react'
import { toast } from 'sonner'
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, RadioGroup, RadioGroupItem } from '@nomik/ui'
import { useUpdateChannel } from '../hooks/useAgentMessaging'
import type { ChannelPolicy, ChannelSummary } from '../types'

// Operator-facing channel settings. The backend models delivery as (trigger × responder); this
// editor collapses the two into ONE plain-language choice of "when do the agents reply", because
// that pairing is what the human actually reasons about. @mentions always reach an agent regardless
// of the setting — only UN-@mentioned posts are governed here. Backend PATCH already merges a partial
// `policy`, so we send only the two fields we own (trigger + responder) and leave the rest intact.
type ReplyMode = 'mention' | 'lead' | 'all'

const OPTIONS: { value: ReplyMode; label: string; hint: string }[] = [
  { value: 'mention', label: 'Only when I @mention an agent', hint: 'Agents stay quiet unless you @ them by name. Best for busy rooms with several agents.' },
  { value: 'lead', label: 'The lead agent answers everything', hint: 'Every message goes to this channel’s lead agent, who replies or pulls others in. Best for a 1-on-1 working channel.' },
  { value: 'all', label: 'Every agent answers everything', hint: 'All agents in the channel see and can reply to every message.' },
]

// Map the stored policy → the editor's single choice. Delivery treats trigger:'all' with no
// responder as 'all' (gateway: `responder ?? 'all'`), so mirror that here. 'cascade' is an advanced
// agent-orchestration trigger with no operator surface — show it as the mention-gated choice.
function currentMode(p: ChannelPolicy): ReplyMode {
  if (p.trigger !== 'all') return 'mention'
  return (p.responder ?? 'all') === 'lead' ? 'lead' : 'all'
}

function patchFor(mode: ReplyMode): Partial<ChannelPolicy> {
  if (mode === 'mention') return { trigger: 'mention' }
  if (mode === 'lead') return { trigger: 'all', responder: 'lead' }
  return { trigger: 'all', responder: 'all' }
}

interface ChannelSettingsDialogProps {
  channel: ChannelSummary
  onClose: () => void
}

export function ChannelSettingsDialog({ channel, onClose }: ChannelSettingsDialogProps) {
  const [mode, setMode] = useState<ReplyMode>(() => currentMode(channel.policy))
  const update = useUpdateChannel()

  const save = () => {
    update.mutate(
      { channelId: channel.id, patch: { policy: patchFor(mode) } },
      {
        onSuccess: () => { toast.success('Channel settings saved'); onClose() },
        onError: (e) => toast.error(`Couldn’t save: ${(e as Error).message}`),
      },
    )
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Channel settings · #{channel.title}</DialogTitle>
          <DialogDescription>
            Choose when the agents here reply. @mentioning an agent always reaches it, whatever you pick.
          </DialogDescription>
        </DialogHeader>

        <RadioGroup value={mode} onValueChange={(v) => setMode(v as ReplyMode)} className="space-y-0">
          {OPTIONS.map((o) => (
            <label key={o.value} className="flex items-start gap-2 p-2 rounded-md cursor-pointer hover:bg-accent">
              <RadioGroupItem value={o.value} className="mt-1" />
              <span>
                <span className="text-sm font-medium">{o.label}</span>
                <span className="block text-xs text-muted-foreground">{o.hint}</span>
              </span>
            </label>
          ))}
        </RadioGroup>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="default" disabled={update.isPending} onClick={save}>
            {update.isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
