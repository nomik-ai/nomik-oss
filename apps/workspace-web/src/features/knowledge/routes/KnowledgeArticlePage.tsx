import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { LoadingState, StateBanner } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useKnowledgeItem } from '../hooks/useKnowledge'
import { KnowledgeArticle } from '../components/KnowledgeArticle'
import { KnowledgeEditor } from '../components/KnowledgeEditor'

// One page for three states: author (/knowledge/new, no itemId), view, and edit
// (toggled in place). Article + editor share the narrow reading column.
export function KnowledgeArticlePage() {
  const { wsId = '', itemId } = useParams()
  const navigate = useNavigate()
  const isNew = !itemId
  const [editing, setEditing] = useState(false)
  const query = useKnowledgeItem(wsId, itemId)

  // Reset edit mode when navigating between articles.
  useEffect(() => { setEditing(false) }, [itemId])

  if (!wsId) return null

  const back = `/workspaces/${wsId}/knowledge`

  return (
    <WorkspaceShell subpath="knowledge">
      <div className="overflow-y-auto">
        <div className="container mx-auto max-w-3xl px-4 py-8">
          {isNew ? (
            <KnowledgeEditor
              workspaceId={wsId}
              mode="create"
              onSaved={(item) => navigate(`/workspaces/${wsId}/knowledge/${item.id}`)}
              onCancel={() => navigate(back)}
            />
          ) : query.isLoading ? (
            <LoadingState block label="Loading article…" className="py-20" />
          ) : query.isError || !query.data ? (
            <StateBanner tone="error" title="Could not load this article" body="It may have been retired, or you may not have access." />
          ) : editing ? (
            <KnowledgeEditor
              workspaceId={wsId}
              mode="edit"
              item={query.data}
              onSaved={() => setEditing(false)}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <KnowledgeArticle workspaceId={wsId} item={query.data} onEdit={() => setEditing(true)} />
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default KnowledgeArticlePage
