import { PauseCircle, PlayCircle, Plus } from 'lucide-react'
import { Avatar } from '@/shared/components/ui/avatar'
import { Button, Callout, Icon } from '@nomik/ui'
import { ChatAvatarSlot } from './ChatAvatarSlot'
import type { AgentLimit } from '../hooks/useChannelTimeline'

export type ControlFn = (agentId: string, action: 'resume' | 'set_thread_budget', value?: number) => void

// A rate-throttled turn: the agent exceeded its per-thread turns/min and paused (auto-recovers as the
// window cools). Offer Resume (clear the window now) and +10/min to the rate, via the control plane.
// Kept as its own row type — qualitatively different from an in-flight turn (a notice with controls,
// not a turn in progress), so it stays out of the unified pending-turn placeholder model.
export function BudgetPausedRow({
  id, label, limit, onControl,
}: { id: string; label: string; limit?: AgentLimit; onControl?: ControlFn }) {
  const max = limit?.max ?? 0
  return (
    <div className="flex gap-2 px-5 py-1 mt-2">
      <ChatAvatarSlot>
        <Avatar id={id} label={label} />
      </ChatAvatarSlot>
      <div className="min-w-0 flex-1">
        <Callout variant="warning" size="sm">
          <div className="flex items-center gap-1.5 font-medium">
            <Icon icon={PauseCircle} size="sm" /> {label} paused — {max || ''} turns/min rate limit (auto-resumes as it cools)
          </div>
          {onControl && (
            <div className="flex gap-1 mt-1.5">
              <Button size="xs" variant="default" onClick={() => onControl(id, 'resume')}><Icon icon={PlayCircle} size="xs" className="mr-1" /> Resume</Button>
              <Button size="xs" variant="outline" onClick={() => onControl(id, 'set_thread_budget', (max || 10) + 10)}><Icon icon={Plus} size="xs" className="mr-1" /> +10/min</Button>
            </div>
          )}
        </Callout>
      </div>
    </div>
  )
}
