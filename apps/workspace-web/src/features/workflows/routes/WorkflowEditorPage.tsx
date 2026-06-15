import { useMemo } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'

import { LoadingState, StateBanner } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useCreateWorkflow, useUpdateWorkflow, useWorkflow } from '../hooks/useWorkflow'
import { WorkflowDagEditor } from '../components/WorkflowDagEditor/WorkflowDagEditor'
import type { WorkflowSpec } from '../api/types'

const EMPTY_SPEC: WorkflowSpec = {
  id: 'wf_new_workflow',
  name: 'New workflow',
  description: '',
  durability: 'standard',
  visibility: 'private',
  trigger: { kind: 'manual' },
  inputs: {},
  steps: [
    { id: 'noop', kind: 'transform', expression: '$' },
  ],
}

export function WorkflowEditorPage() {
  const { wsId = '', workflowId = '' } = useParams()
  const navigate = useNavigate()
  const isNew = workflowId === 'new'

  const { data: detail, isLoading } = useWorkflow(isNew ? null : wsId, isNew ? null : workflowId)
  const createMutation = useCreateWorkflow(wsId)
  const updateMutation = useUpdateWorkflow(wsId, isNew ? null : workflowId)

  const initialSpec = useMemo<WorkflowSpec | null>(() => {
    if (isNew) return EMPTY_SPEC
    return detail?.spec ?? null
  }, [isNew, detail?.spec])

  const handleSave = async (spec: WorkflowSpec) => {
    if (isNew) {
      const { workflow } = await createMutation.mutateAsync(spec)
      toast.success(`Created ${workflow.name}`)
      navigate(`/workspaces/${wsId}/workflows/${workflow.id}/edit`, { replace: true })
    } else {
      await updateMutation.mutateAsync(spec)
      toast.success('Saved')
    }
  }

  if (!wsId) return null

  if (isLoading && !isNew) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LoadingState block label="Loading workflow…" />
      </div>
    )
  }

  if (!initialSpec) {
    return (
      <WorkspaceShell subpath="workflows">
        <div className="container mx-auto max-w-3xl px-4 py-12">
          <StateBanner tone="error" title="Workflow not found" body="This workflow may have been deleted or you may not have access." />
        </div>
      </WorkspaceShell>
    )
  }

  return (
    <WorkspaceShell subpath="workflows">
      <WorkflowDagEditor
        workspaceId={wsId}
        workflowId={isNew ? null : workflowId}
        isNew={isNew}
        initialSpec={initialSpec}
        onSave={handleSave}
        saving={createMutation.isPending || updateMutation.isPending}
      />
    </WorkspaceShell>
  )
}

export default WorkflowEditorPage
