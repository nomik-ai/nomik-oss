import { useParams } from 'react-router'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { KnowledgeBrowser } from '../components/KnowledgeBrowser'
import { KnowledgeTabs } from '../components/KnowledgeTabs'

export function KnowledgePage() {
  const { wsId = '' } = useParams()
  if (!wsId) return null
  return (
    <WorkspaceShell subpath="knowledge">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <KnowledgeTabs />
          <KnowledgeBrowser workspaceId={wsId} />
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default KnowledgePage
