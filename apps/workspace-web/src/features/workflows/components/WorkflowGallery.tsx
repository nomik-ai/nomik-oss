import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Bot, Plus, Search, Sparkles, User, X } from 'lucide-react'
import { Button, Card, EmptyState, Input, LoadingState, Icon, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useWorkflowList } from '../hooks/useWorkflowList'
import { useCreateRun } from '../hooks/useWorkflowRuns'
import type { WorkflowRow } from '../api/types'
import { WorkflowCard } from './WorkflowCard'

interface Props {
  workspaceId: string
  onCreate?: () => void
  // Exit the workflows surface (the header X) — returns to chat. Same affordance as the other views.
  onClose?: () => void
}

interface Section {
  key: 'agent' | 'human'
  title: string
  icon: typeof Bot
  rows: WorkflowRow[]
}

export function WorkflowGallery({ workspaceId, onCreate, onClose }: Props) {
  const navigate = useNavigate()
  const { data: workflows, isLoading, isError, error, refetch } = useWorkflowList(workspaceId)
  const createRun = useCreateRun(workspaceId)
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const rows = workflows ?? []
    const q = query.trim().toLowerCase()
    if (!q) return rows
    return rows.filter((wf) => {
      if (wf.name.toLowerCase().includes(q)) return true
      if (wf.description && wf.description.toLowerCase().includes(q)) return true
      if (wf.id.toLowerCase().includes(q)) return true
      return false
    })
  }, [workflows, query])

  const sections: Section[] = useMemo(() => {
    const human = filtered.filter((wf) => wf.authorKind === 'human')
    const agent = filtered.filter((wf) => wf.authorKind === 'agent')
    const out: Section[] = []
    // Templates + human-authored share the 'human' authorKind today (the
    // BuiltInWorkflowInstaller stamps the workspace owner as authorId). A
    // backend marker would let us split "system templates" out — until
    // then we treat them as one bucket.
    if (human.length > 0) out.push({ key: 'human', title: 'Built by humans (incl. templates)', icon: User, rows: human })
    if (agent.length > 0) out.push({ key: 'agent', title: 'Built by agents', icon: Bot, rows: agent })
    return out
  }, [filtered])

  const handleRun = (workflowId: string) => {
    createRun.mutate(
      { workflowId },
      {
        onSuccess: ({ runId }) => {
          toast.success(`Run started: ${runId.slice(0, 8)}…`)
          navigate(`/workspaces/${workspaceId}/workflow-runs/${runId}`)
        },
        onError: (err) => toast.error(extractApiErrorMessage(err)),
      },
    )
  }

  if (isLoading) {
    return <LoadingState block label="Loading workflows…" className="py-16" />
  }

  if (isError) {
    return <StateBanner tone="error" title="Could not load workflows" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: refetch }} />
  }

  const rows = workflows ?? []
  const totalCount = rows.length
  const matchCount = filtered.length

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">Workflows</h2>
          <p className="text-sm text-muted-foreground">
            Multi-step pipelines that compose connectors, agents, and approvals.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {onCreate ? (
            <Button onClick={onCreate} size="sm" className="gap-1.5">
              <Icon icon={Plus} />
              New workflow
            </Button>
          ) : null}
          {onClose ? (
            <Button variant="ghost" size="icon-sm" aria-label="Close workflows" onClick={onClose}>
              <Icon icon={X} />
            </Button>
          ) : null}
        </div>
      </div>

      {totalCount === 0 ? (
        // First-run onboarding: built-ins should auto-install, but if the
        // page reaches here with zero rows the user needs a non-confusing
        // path forward (refresh vs build from scratch).
        <EmptyState
          icon={Sparkles}
          title="Welcome to Workflows"
          description="Workflows compose connectors, agents, and approvals into multi-step pipelines. Built-in templates auto-install on workspace creation — if this is a brand-new workspace, refresh in a few seconds. Or start from a blank spec."
          action={onCreate ? (
            <Button onClick={onCreate} size="sm" className="gap-1.5">
              <Icon icon={Plus} />
              Start blank
            </Button>
          ) : undefined}
        />
      ) : (
        <>
          {/* Search bar — surfaces only when there's something to search.
              Filters across name + description + workflow id (the latter
              lets operators jump straight to wf_feature_pipeline etc.). */}
          <div className="relative">
            <Icon icon={Search} size="sm" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${totalCount} workflow${totalCount === 1 ? '' : 's'}…`}
              className="pl-9"
              aria-label="Search workflows"
            />
            {query ? (
              <p className="mt-1 text-label-xs text-muted-foreground">
                {matchCount} of {totalCount} match
              </p>
            ) : null}
          </div>

          {matchCount === 0 ? (
            <Card className="border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
              No workflows match “{query}”.
            </Card>
          ) : (
            sections.map((section) => {
              const IconCmp = section.icon
              return (
                <section key={section.key} className="space-y-3">
                  <div className="flex items-center gap-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    <IconCmp className="h-3.5 w-3.5" />
                    {section.title}
                    <span className="font-normal normal-case">· {section.rows.length}</span>
                  </div>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {section.rows.map((wf) => (
                      <WorkflowCard
                        key={wf.id}
                        workspaceId={workspaceId}
                        workflow={wf}
                        onRun={handleRun}
                        runDisabled={createRun.isPending}
                      />
                    ))}
                  </div>
                </section>
              )
            })
          )}
        </>
      )}
    </div>
  )
}
