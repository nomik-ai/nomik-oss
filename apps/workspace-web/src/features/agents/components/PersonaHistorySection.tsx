import { History, User, Bot } from 'lucide-react'
import { Badge, Card, CardContent, EmptyState, Icon, LoadingState, StateBanner, TooltipHint, cn } from '@nomik/ui'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import { useAgentPersonaHistory } from '../manage/hooks/useAgentPersonaHistory'
import { versionOf, type PersonaHistoryEntry } from '../manage/api/personaHistoryApi'

// next-UX P4 (gap 3.2) — the agent's persona version history. Reads the append-only change log the
// persona PATCH writes (op merge|replace, the patch applied, before/after snapshots, reason, actor),
// newest first. Each row shows the version it produced, who changed it, why, and the recorded change
// (the patch) as the diff. Makes the optimistic-concurrency version (the If-Match token) visible.
export function PersonaHistorySection({ agentId, active }: { agentId: string; active: boolean }) {
  const { data: entries = [], isLoading, isError, refetch } = useAgentPersonaHistory(agentId, active)

  if (isLoading) return <LoadingState label="Loading version history…" block className="py-12" />
  if (isError) {
    return (
      <StateBanner
        tone="error"
        title="Couldn’t load version history"
        body="The persona change log for this agent couldn’t be read."
        action={{ label: 'Retry', onClick: () => void refetch() }}
        className="m-4"
      />
    )
  }

  // Current version = the newest entry's resulting version (the change log is newest-first).
  const currentVersion = entries.length ? versionOf(entries[0].after) : null

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="inline-flex items-center gap-1.5 text-sm font-semibold">
            <Icon icon={History} size="sm" className="text-muted-foreground" /> Version history
          </h3>
          <p className="mt-0.5 text-code-xs text-muted-foreground">
            Every persona edit, newest first — the version it produced, who changed it, and what
            changed. The version is the optimistic-concurrency token an edit must match to land.
          </p>
        </div>
        {currentVersion != null && (
          <TooltipHint label="Current persona version">
            <Badge className="shrink-0 bg-signature-tint font-mono text-signature" aria-label="Current persona version">
              v{currentVersion}
            </Badge>
          </TooltipHint>
        )}
      </div>

      {entries.length === 0 ? (
        <EmptyState
          icon={History}
          title="No edits yet"
          description="When this agent’s persona or identity is edited, each change shows here with a diff."
        />
      ) : (
        <Card>
          <CardContent className="p-0">
            <ul className="divide-y divide-border">
              {entries.map((e) => (
                <PersonaHistoryRow key={e.id} entry={e} />
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  )
}

function PersonaHistoryRow({ entry }: { entry: PersonaHistoryEntry }) {
  const fmt = useFormatters()
  const version = versionOf(entry.after)
  const isAgentActor = entry.actorKind === 'agent'
  const patchKeys = entry.patch && typeof entry.patch === 'object' ? Object.keys(entry.patch) : []
  const hasPatch = patchKeys.length > 0

  return (
    <li className="px-4 py-3">
      <div className="flex items-center gap-2">
        {version != null && (
          <Badge className="shrink-0 bg-muted font-mono text-muted-foreground">v{version}</Badge>
        )}
        <Badge
          className={cn(
            'shrink-0 capitalize',
            entry.op === 'replace' ? 'bg-warning-tint text-warning' : 'bg-muted text-muted-foreground',
          )}
          title={entry.op === 'replace' ? 'Full persona replacement' : 'Merged into the existing persona'}
        >
          {entry.op}
        </Badge>
        <span className="inline-flex min-w-0 items-center gap-1 text-code-xs text-muted-foreground">
          <Icon icon={isAgentActor ? Bot : User} size="xs" className="shrink-0" />
          <span className="truncate">{isAgentActor ? 'agent' : 'operator'}</span>
        </span>
        <span className="ml-auto shrink-0 text-code-xs text-muted-foreground" title={fmt.instant(entry.createdAt)}>
          {timeAgo(entry.createdAt, fmt.ctx)}
        </span>
      </div>

      {entry.reason && (
        <p className="mt-1.5 text-sm text-foreground/80">{entry.reason}</p>
      )}

      {hasPatch && (
        <details className="mt-1.5 group">
          <summary className="cursor-pointer text-code-xs text-muted-foreground hover:text-foreground">
            What changed · {patchKeys.length} field{patchKeys.length === 1 ? '' : 's'}
          </summary>
          <pre className="mt-1.5 max-h-64 overflow-auto rounded-md border border-border bg-surface-2/40 p-2.5 text-code-xs text-foreground/80">
            {JSON.stringify(entry.patch, null, 2)}
          </pre>
        </details>
      )}
    </li>
  )
}
