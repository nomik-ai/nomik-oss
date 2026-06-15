import { useMemo, useState } from 'react'
import { Link, useParams } from 'react-router'
import { Network, GitBranch } from 'lucide-react'
import { Button, cn, EmptyState, Icon, LoadingState, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useAgentLabel } from '@/features/knowledge/hooks/useAgentLabel'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useWorkflow } from '../hooks/useWorkflow'
import { useWorkflowVersions } from '../hooks/useWorkflowVersions'
import { WorkflowVersionDiff } from '../components/WorkflowVersionDiff'
import { useFormatters } from '@/shared/intl'

// Versions tab — every workflow_version row for this workflow rendered as a
// rail on the left; click any row to set Head; Shift+click sets Base (or the
// row IMMEDIATELY BELOW the head defaults as Base). Diff renders on the
// right via @codemirror/merge against canonical YAML for both specs.

export function WorkflowVersionsPage() {
  const fmt = useFormatters()
  const { wsId = '', workflowId = '' } = useParams()
  const { data: detail } = useWorkflow(wsId || null, workflowId || null)
  const { data: versions, isLoading, isError, error, refetch } = useWorkflowVersions(wsId || null, workflowId || null)
  const resolveAgentLabel = useAgentLabel()

  // Defaults: head = newest, base = next-newest (or same as head if there's
  // only one version, in which case the diff is empty + intentional).
  const [headVersion, setHeadVersion] = useState<number | null>(null)
  const [baseVersion, setBaseVersion] = useState<number | null>(null)

  // Resolve the chosen pair, falling back to (newest, predecessor) when
  // either pick is unset or no longer present.
  const { headRow, baseRow } = useMemo(() => {
    const rows = versions ?? []
    if (rows.length === 0) return { headRow: null, baseRow: null }
    const sorted = [...rows].sort((a, b) => b.version - a.version)
    const head = headVersion != null
      ? sorted.find((v) => v.version === headVersion) ?? sorted[0]
      : sorted[0]
    const fallbackBase = sorted.find((v) => v.version < head.version) ?? head
    const base = baseVersion != null
      ? sorted.find((v) => v.version === baseVersion) ?? fallbackBase
      : fallbackBase
    return { headRow: head, baseRow: base }
  }, [versions, headVersion, baseVersion])

  if (!wsId || !workflowId) return null

  return (
    <WorkspaceShell subpath="workflows">
      <div className="flex h-full flex-col">
        <div className="border-b border-border bg-card/40 px-4 py-3">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-lg font-semibold tracking-tight">
                Version history — {detail?.workflow?.name ?? workflowId}
              </h2>
              <p className="text-xs text-muted-foreground">
                Every save creates a new version. Click any row to compare its
                spec against its predecessor; Shift+click a second row to set
                an arbitrary base.
              </p>
            </div>
            <Button asChild variant="outline" size="sm" className="gap-1.5">
              <Link to={`/workspaces/${wsId}/workflows/${workflowId}/edit`}>
                <Icon icon={Network} />
                Visual editor
              </Link>
            </Button>
          </div>
        </div>

        {isLoading ? (
          <LoadingState block label="Loading version history…" className="py-16" />
        ) : isError ? (
          <div className="p-6">
            <StateBanner tone="error" title="Couldn't load version history" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: refetch }} />
          </div>
        ) : (versions?.length ?? 0) === 0 ? (
          <div className="flex flex-1 items-center justify-center p-8">
            <EmptyState icon={GitBranch} title="No versions yet" description="Save the workflow to create v1." variant="bare" />
          </div>
        ) : (
          <div className="flex flex-1 overflow-hidden">
            <aside className="w-72 shrink-0 overflow-y-auto border-r border-border bg-card/30">
              {(versions ?? []).slice().sort((a, b) => b.version - a.version).map((v) => {
                const isHead = headRow?.version === v.version
                const isBase = baseRow?.version === v.version && baseRow.version !== headRow?.version
                return (
                  <button
                    key={v.version}
                    onClick={(e) => {
                      if (e.shiftKey) setBaseVersion(v.version)
                      else { setHeadVersion(v.version); setBaseVersion(null) }
                    }}
                    className={cn(
                      'flex w-full items-start gap-2 border-b border-border px-3 py-2 text-left hover:bg-accent',
                      isHead && 'bg-primary/[0.06] border-l-2 border-l-primary pl-[10px]',
                      isBase && !isHead && 'bg-signature-tint border-l-2 border-l-signature pl-[10px]',
                    )}
                    title={isHead ? 'Head — shift+click another row to set Base' : 'Click to set Head; shift+click to set Base'}
                    aria-label={`Version ${v.version}${isHead ? ' (head)' : ''} — click to compare`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-sm font-medium">
                        v{v.version}
                        {isHead ? <span className="text-code-xs uppercase text-primary">head</span> : null}
                        {isBase && !isHead ? <span className="text-code-xs uppercase text-signature">base</span> : null}
                      </div>
                      <div className="text-code-xs text-muted-foreground">
                        {fmt.instant(v.createdAt)}
                      </div>
                      <div className="text-code-xs text-muted-foreground truncate">
                        by {resolveAgentLabel(v.createdBy) ?? v.createdBy.slice(0, 8)}
                      </div>
                    </div>
                  </button>
                )
              })}
            </aside>
            <section className="flex-1 overflow-hidden">
              {headRow && baseRow ? (
                <WorkflowVersionDiff
                  baseSpec={baseRow.spec}
                  headSpec={headRow.spec}
                  baseLabel={`v${baseRow.version}`}
                  headLabel={`v${headRow.version}`}
                />
              ) : (
                <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                  Pick a version to diff.
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </WorkspaceShell>
  )
}

export default WorkflowVersionsPage
