import { Avatar as NomikAvatar, type AgentStatus } from '@nomik/ui/patterns'
import { colorFor, isOracle } from '@/shared/lib/identity'
import type { AgentLiveStatus } from '@/features/agents/types'

// Thin adapter over @nomik/ui's Avatar. The workspace passes its auth-aware
// colorFor() (which special-cases the operator) and maps AgentLiveStatus →
// the design-system AgentStatus enum. Single shape across humans + agents —
// identity reads via colour, not shape (Slack pattern). The chief-of-staff
// agent (Nomik/Oracle) collapses to the brand mark via tone="oracle" — the
// same recipe the chat MessageAvatar uses, so the sidebar/roster match chat.

const STATUS_MAP: Record<AgentLiveStatus, AgentStatus> = {
  working:    'work',     // color = positive (no pulse)
  online:     'live',     // color = positive
  standby:    'wait',     // color = warning
  connecting: 'wait',
  offline:    'offline',
}

interface AvatarProps {
  id: string
  label: string
  status?: AgentLiveStatus
  size?: 'sm' | 'md'
  className?: string
  /** Surface the avatar sits on — drives the status-dot ring color so the dot
   *  reads as notched-into the surface. Sidebar/popover/channel-header callers
   *  should set this; defaults to canvas. */
  surface?: 'background' | 'sidebar' | 'popover' | 'channel-header' | 'card'
  /** Optional photo URL. When set, the photo covers the monogram; a failed
   *  load falls back to the coloured initials. Used for operators with an
   *  uploaded avatar. */
  imageUrl?: string | null
}

export function Avatar({ id, label, status, size = 'md', surface = 'background', className, imageUrl }: AvatarProps) {
  const c = colorFor(id, label)
  // The chief-of-staff (Nomik) renders the brand mark via tone="oracle"; the
  // tone recipe owns the surface, so the persona color is ignored for it.
  const oracle = isOracle(label)
  return (
    <NomikAvatar
      name={label}
      color={c.bg}
      tone={oracle ? 'oracle' : 'default'}
      size={size}
      status={status ? STATUS_MAP[status] : undefined}
      surface={surface}
      className={className}
      imageUrl={imageUrl ?? null}
    />
  )
}
