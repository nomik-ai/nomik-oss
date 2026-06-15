import { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { Network, Save } from 'lucide-react'
import { Button, Spinner, Icon } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useWorkflow, useCreateWorkflow, useUpdateWorkflow } from '../hooks/useWorkflow'
import { WorkflowYamlEditor } from '../components/WorkflowYamlEditor'
import type { WorkflowSpec } from '../api/types'

export function WorkflowYamlPage() {
  const { wsId = '', workflowId = '' } = useParams()
  const navigate = useNavigate()
  const isNew = workflowId === 'new'

  const { data: detail, isLoading } = useWorkflow(isNew ? null : wsId, isNew ? null : workflowId)
  const createMutation = useCreateWorkflow(wsId)
  const updateMutation = useUpdateWorkflow(wsId, isNew ? null : workflowId)

  const [pendingSpec, setPendingSpec] = useState<WorkflowSpec | null>(null)
  const [lintErrors, setLintErrors] = useState<string[]>([])

  if (!wsId) return null

  const initialSpec = isNew ? null : detail?.spec ?? null
  const handleSave = () => {
    if (!pendingSpec) {
      toast.error('Fix the highlighted errors before saving.')
      return
    }
    if (isNew) {
      createMutation.mutate(pendingSpec, {
        onSuccess: ({ workflow }) => {
          toast.success(`Created ${workflow.name}`)
          navigate(`/workspaces/${wsId}/workflows/${workflow.id}/yaml`, { replace: true })
        },
      })
    } else {
      updateMutation.mutate(pendingSpec, {
        onSuccess: () => toast.success('Saved'),
      })
    }
  }

  const saving = createMutation.isPending || updateMutation.isPending

  return (
    <WorkspaceShell subpath="workflows">
      <div className="overflow-y-auto">
        <div className="container mx-auto max-w-5xl px-4 py-8">
      <div className="mb-6 flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold tracking-tight truncate">
            {isNew ? 'New workflow' : detail?.workflow?.name ?? 'Workflow'}
          </h2>
          <p className="text-sm text-muted-foreground">
            YAML view. Round-trips with the visual editor — both produce the same canonical spec.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!isNew ? (
            <Button asChild variant="outline" size="sm" className="gap-1.5">
              <Link to={`/workspaces/${wsId}/workflows/${workflowId}/edit`}>
                <Icon icon={Network} />
                Visual editor
              </Link>
            </Button>
          ) : null}
          <Button
            onClick={handleSave}
            disabled={saving || !pendingSpec || lintErrors.length > 0}
            size="sm"
            className="gap-1.5"
          >
            {saving ? <Spinner size="sm" /> : <Icon icon={Save} />}
            Save
          </Button>
        </div>
      </div>

      {isLoading && !isNew ? (
        <div className="flex items-center justify-center py-16 text-muted-foreground">
          <Spinner size="md" />
        </div>
      ) : (
        <WorkflowYamlEditor
          initialSpec={initialSpec}
          onChange={(spec, _raw, errors) => {
            setPendingSpec(spec)
            setLintErrors(errors)
          }}
        />
      )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default WorkflowYamlPage
