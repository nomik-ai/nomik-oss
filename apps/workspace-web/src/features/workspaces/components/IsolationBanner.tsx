import { useParams } from 'react-router'
import { Lock } from 'lucide-react'
import { Icon } from '@nomik/ui'
import { useMyWorkspaces } from '@/features/member-context/hooks/useMemberContext'

// next-UX P1 (frame 07, "My Space") — the isolation-reassurance banner. The wall is REAL
// (FORCE RLS scope + a per-workspace NATS account + vault AAD sealed to this workspace —
// the exact same wall that separates two organizations) and the personal-member guard
// (409 WORKSPACE_PERSONAL_IMMUTABLE) keeps the space one-member forever; this strip just
// SAYS so, on every surface of a personal space. Non-personal workspaces render nothing.
export function IsolationBanner() {
  const { wsId } = useParams()
  const { data: workspaces } = useMyWorkspaces()
  const ws = workspaces?.find((w) => w.id === wsId)
  if (ws?.kind !== 'personal') return null

  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-info/30 bg-info-tint px-4 py-1.5 text-xs text-muted-foreground">
      <Icon icon={Lock} size="xs" className="shrink-0 text-info" />
      <span className="truncate">
        <span className="font-medium text-foreground">Private to you.</span>{' '}
        This space rides the same isolation wall that separates organizations — its own row-level
        security scope, its own message broker account, a vault sealed to this space. No one can be
        added to it.
      </span>
    </div>
  )
}
