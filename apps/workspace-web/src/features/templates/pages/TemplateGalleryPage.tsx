import { useNavigate } from 'react-router'
import { LayoutGrid } from 'lucide-react'
import { EmptyState, LoadingState, PageHeader, StateBanner } from '@nomik/ui'
import { TemplateCard } from '../components/TemplateCard'
import { useTemplates } from '../hooks/useTemplates'
import { useWorkspacePath } from '@/features/workspaces/hooks/useWorkspacePath'

export function TemplateGalleryPage() {
  const navigate = useNavigate()
  const ws = useWorkspacePath()
  // ?kind=squad → only fleet templates. The single-agent templates live in
  // the same backend table; AgentForm consumes them via useTemplates({kind:'agent'}).
  const { data: templates, isLoading, isError, refetch } = useTemplates({ kind: 'squad' })

  return (
    <div className="space-y-6">
      <PageHeader
        icon={LayoutGrid}
        title="Templates"
        description="Stand up a ready-made squad, or start blank. Templates are the starting point — you and the Oracle shape the fleet from there."
      />
      {isLoading && <LoadingState label="Loading templates…" block />}
      {isError && (
        <StateBanner
          tone="error"
          title="Couldn't load templates"
          body="Could not load templates. Try refreshing."
          action={{ label: 'Retry', onClick: () => void refetch() }}
        />
      )}
      {templates && templates.length === 0 && (
        <EmptyState
          icon={LayoutGrid}
          title="No squad templates yet"
          description="Squad templates will appear here once they are published for this workspace."
        />
      )}
      {templates && templates.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {templates.map((t) => (
            <TemplateCard
              key={t.id}
              template={t}
              onSelect={(tpl) => navigate(ws(`templates/${tpl.id}`))}
            />
          ))}
        </div>
      )}
    </div>
  )
}
