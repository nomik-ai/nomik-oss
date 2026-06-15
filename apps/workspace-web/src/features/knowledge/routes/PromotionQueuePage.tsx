import { useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useMemberContext } from '@/features/member-context/hooks/useMemberContext'
import { PromotionQueue } from '../components/PromotionQueue'
import { KnowledgeTabs } from '../components/KnowledgeTabs'

export function PromotionQueuePage() {
  const { wsId = '' } = useParams()
  const { data: member } = useMemberContext()
  const isOwner = member?.profile.role === 'founder'
  if (!wsId) return null
  return (
    <WorkspaceShell subpath="knowledge">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <KnowledgeTabs />
          <PromotionQueue workspaceId={wsId} isOwner={isOwner} />
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default PromotionQueuePage
