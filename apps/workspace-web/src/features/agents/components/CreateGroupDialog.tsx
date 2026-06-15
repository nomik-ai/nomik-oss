import { useEffect, useState } from 'react'
import { Hash, Volume2, Video, Lock } from 'lucide-react'
import { Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Dot, Icon, Input, RadioGroup, RadioGroupItem, Switch } from '@nomik/ui'
import { STATUS_DOT } from '@/shared/lib/status'
import { useWorkspaceMembers } from '../hooks/useWorkspaceMembers'
import { getOperatorId } from '@/features/auth/operator'
import type { AgentSummary, ChannelMediaMode, ChannelTrigger } from '../types'

interface CreateGroupDialogProps {
  agents: AgentSummary[]
  onClose: () => void
  // WS5 (D-VOICE-34) — `media` is set when the type selector picks voice/video (the new channel
  // opens as a room). Absent for a plain text channel.
  // P5 — `private` makes a #leadership-style locked channel: `memberIds` is the explicit people ACL.
  onCreate: (input: { title: string; memberIds: string[]; policy: { trigger: ChannelTrigger; allowAgentCascade: boolean }; media?: { mode: ChannelMediaMode; enabled: boolean }; private?: boolean }) => void
  creating?: boolean
  // Member ids pre-checked on open — Nomik (the orchestrator) is passed here so every new channel
  // starts with it selected. Filtered to ids actually in `agents` so a stale id never blocks create.
  defaultMemberIds?: string[]
}

// Channel type selector — text vs a voice/video room (WS5). 'text' = no media block (today's default).
const TYPES: { value: 'text' | ChannelMediaMode; label: string; icon: typeof Hash }[] = [
  { value: 'text', label: 'Text', icon: Hash },
  { value: 'voice', label: 'Voice', icon: Volume2 },
  { value: 'video', label: 'Video', icon: Video },
]

const TRIGGERS: { value: ChannelTrigger; label: string; hint: string }[] = [
  { value: 'all', label: 'Everyone answers', hint: 'every message is answered by all online members (group chat)' },
  { value: 'mention', label: 'Mention-gated', hint: 'agents act only when @mentioned (quieter / cheaper)' },
  { value: 'cascade', label: 'Cascade', hint: '@mention + agents may @mention each other to collaborate' },
]

function label(a: AgentSummary): string {
  return a.alias ?? a.id.slice(0, 8)
}

export function CreateGroupDialog({ agents, onClose, onCreate, creating, defaultMemberIds }: CreateGroupDialogProps) {
  const [title, setTitle] = useState('')
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set((defaultMemberIds ?? []).filter((id) => agents.some((a) => a.id === id))),
  )
  const [trigger, setTrigger] = useState<ChannelTrigger>('all')
  const [cascade, setCascade] = useState(false)
  const [type, setType] = useState<'text' | ChannelMediaMode>('text')
  // P5 — a private (#leadership) channel: the picker switches from agents to workspace PEOPLE, the
  // member list becomes the explicit read/write ACL, and the agent-fan-out controls (type/trigger)
  // drop away (a private channel is a text walled room; agents are never auto-added).
  const [isPrivate, setIsPrivate] = useState(false)
  const isMedia = !isPrivate && type !== 'text'

  // The workspace's other people — the selectable ACL for a private channel. You (the creator) are
  // always a member server-side, so you're excluded from the list; pick the colleagues to add.
  const people = useWorkspaceMembers()
  const operatorId = getOperatorId()
  const peopleList = (people.data ?? []).filter((m) => m.principalId !== operatorId)

  // Switching the private toggle changes what `selected` MEANS (agent ids ↔ people principal ids),
  // so clear it to avoid submitting stale ids from the other mode.
  useEffect(() => { setSelected(new Set()) }, [isPrivate])

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // A private channel can start with just you (add people later); an open channel needs ≥1 agent.
  const canCreate = title.trim().length > 0 && (isPrivate || selected.size > 0) && !creating

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md max-h-[80vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isPrivate ? 'New private channel' : isMedia ? `New ${type} room` : 'New group channel'}</DialogTitle>
          <DialogDescription>
            {isPrivate
              ? 'A locked channel only its members can see. Pick the people who belong here — agents aren’t added, and the channel won’t appear for anyone else.'
              : isMedia
                ? 'Create a room and pick the agent that answers in it. The transcript is normal chat; the live audio/video is an aside panel.'
                : 'Create a channel and pick which agents can post in it.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <label className="flex items-center justify-between p-2 rounded-md border">
            <span className="flex items-center gap-2 text-sm font-medium">
              <Icon icon={Lock} size="xs" /> Private channel
            </span>
            <Switch checked={isPrivate} onCheckedChange={setIsPrivate} />
          </label>

          {!isPrivate && (
            <div>
              <span className="text-sm font-medium mb-1 block">Type</span>
              <div className="flex gap-2">
                {TYPES.map((t) => (
                  <Button
                    key={t.value}
                    type="button"
                    size="sm"
                    variant={type === t.value ? 'signature' : 'outline'}
                    className="flex-1 gap-1.5"
                    onClick={() => setType(t.value)}
                  >
                    <Icon icon={t.icon} size="xs" /> {t.label}
                  </Button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label className="text-sm font-medium mb-1 block">Name</label>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={isPrivate ? 'e.g. leadership' : isMedia ? 'e.g. support-line' : 'e.g. release-crew'} />
          </div>

          {isPrivate ? (
            <div>
              <label className="text-sm font-medium mb-1 block">People ({selected.size})</label>
              <div className="border rounded-md max-h-44 overflow-y-auto divide-y">
                {peopleList.length === 0 && <div className="p-3 text-sm text-muted-foreground">{people.isLoading ? 'Loading people…' : 'No other people in this workspace yet — you can add them later.'}</div>}
                {peopleList.map((m) => (
                  <label key={m.principalId} className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-accent">
                    <Checkbox checked={selected.has(m.principalId)} onCheckedChange={() => toggle(m.principalId)} />
                    <span className="text-sm">{m.displayName?.trim() || 'Member'}</span>
                    {m.role !== 'member' && <span className="text-xs text-muted-foreground ml-auto">{m.role}</span>}
                  </label>
                ))}
              </div>
            </div>
          ) : (
            <div>
              <label className="text-sm font-medium mb-1 block">Members ({selected.size})</label>
              <div className="border rounded-md max-h-44 overflow-y-auto divide-y">
                {agents.length === 0 && <div className="p-3 text-sm text-muted-foreground">No agents available</div>}
                {agents.map((a) => (
                  <label key={a.id} className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-accent">
                    <Checkbox checked={selected.has(a.id)} onCheckedChange={() => toggle(a.id)} />
                    <Dot size="md" className={STATUS_DOT[a.status]} />
                    <span className="font-mono text-sm">{label(a)}</span>
                  </label>
                ))}
              </div>
            </div>
          )}

          {!isPrivate && (
            <div>
              <span className="text-sm font-medium mb-1 block">Trigger policy</span>
              <RadioGroup value={trigger} onValueChange={(v) => setTrigger(v as ChannelTrigger)} className="space-y-0">
                {TRIGGERS.map((t) => (
                  <label key={t.value} className="flex items-start gap-2 p-2 rounded-md cursor-pointer hover:bg-accent">
                    <RadioGroupItem value={t.value} className="mt-1" />
                    <span>
                      <span className="text-sm font-medium">{t.label}</span>
                      <span className="block text-xs text-muted-foreground">{t.hint}</span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            </div>
          )}

          {!isPrivate && trigger === 'cascade' && (
            <label className="flex items-center justify-between p-2 rounded-md border">
              <span className="text-sm">Allow agents to @mention each other</span>
              <Switch checked={cascade} onCheckedChange={setCascade} />
            </label>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="default"
            disabled={!canCreate}
            onClick={() =>
              onCreate({
                title: title.trim(),
                memberIds: [...selected],
                policy: { trigger, allowAgentCascade: !isPrivate && trigger === 'cascade' && cascade },
                ...(isMedia ? { media: { mode: type as ChannelMediaMode, enabled: true } } : {}),
                ...(isPrivate ? { private: true } : {}),
              })
            }
          >
            {creating ? 'Creating…' : 'Create'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
