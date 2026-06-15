import { useNavigate, useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'
import { WorkflowGallery } from '../components/WorkflowGallery'

export function WorkflowGalleryPage() {
  const { wsId = '' } = useParams()
  const navigate = useNavigate()
  const { returnToChat } = useChannelNavigation()
  if (!wsId) return null
  return (
    <WorkspaceShell subpath="workflows">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <WorkflowGallery
            workspaceId={wsId}
            onCreate={() => navigate(`/workspaces/${wsId}/workflows/new/edit`)}
            onClose={returnToChat}
          />
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default WorkflowGalleryPage
